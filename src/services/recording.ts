// SPDX-License-Identifier: AGPL-3.0-only
import {
    EgressStatus,
    EncodedFileOutput,
    EncodedFileType,
    EncodingOptions,
    EncodingOptionsPreset,
    S3Upload,
} from './livekit/sdk.ts';
import { HttpError } from '../errors.ts';
import { createKeyedLock } from './rooms.ts';
import { FINISHED, createEgressJobs, egressError, failureReason, isStreamEgress } from './livekit/egress.ts';
import type { KeyedLock } from './rooms.ts';
import type { Config } from '../config.ts';
import type { EgressService } from './livekit/clients.ts';
import type { EgressInfo } from './livekit/sdk.ts';

// RECORDING_* settings, plus timings tests shorten.
export type RecordingSettings = Pick<Config['recording'], 'layout' | 'quality' | 'localDir' | 's3'> & {
    startTimeoutMs?: number;
    stopTimeoutMs?: number;
    pollMs?: number;
};

interface Quality {
    options: { encodingOptions?: EncodingOptions | EncodingOptionsPreset; audioOnly?: boolean };
    fileType: EncodedFileType;
    ext: string;
}

const savedFiles = (info: EgressInfo): string[] =>
    (info.fileResults || []).map((f) => f.location || f.filename).filter(Boolean);

// For small files: LiveKit has no presets below 720p. The video bitrate is in kbps. The sound isn't set, as egress's
// AAC encoder ignores the bitrate it's given (it's about 130 kbps at every quality).
const small = (width: number, height: number, videoBitrate: number): Quality => ({
    options: { encodingOptions: new EncodingOptions({ width, height, framerate: 20, videoBitrate }) },
    fileType: EncodedFileType.MP4,
    ext: 'mp4',
});

// RECORDING_QUALITY -> egress encoding and file format.
const QUALITY: Record<string, Quality> = {
    '360p': small(640, 360, 300),
    '480p': small(854, 480, 372),
    '720p': {
        options: { encodingOptions: EncodingOptionsPreset.H264_720P_30 },
        fileType: EncodedFileType.MP4,
        ext: 'mp4',
    },
    '1080p': {
        options: { encodingOptions: EncodingOptionsPreset.H264_1080P_30 },
        fileType: EncodedFileType.MP4,
        ext: 'mp4',
    },
    audio: { options: { audioOnly: true }, fileType: EncodedFileType.OGG, ext: 'ogg' },
};

// Room composite recordings (the whole meeting as one file) through LiveKit Egress. A live stream of the room
// (streaming.ts) is an egress too, but not a recording. `onStarted(info)` is called once a recording is really
// capturing (e.g. for the recording.started webhook).
export function createRecorder({
    egressClient,
    recording,
    lock = createKeyedLock(),
    onStarted = () => {},
}: {
    egressClient: EgressService;
    recording: RecordingSettings;
    lock?: KeyedLock;
    onStarted?: (info: EgressInfo) => void;
}) {
    const withRoomLock = lock;
    const startTimeoutMs = recording.startTimeoutMs ?? 30_000;
    const stopTimeoutMs = recording.stopTimeoutMs ?? 30_000;
    const quality = QUALITY[recording.quality] || QUALITY['720p'];
    const jobs = createEgressJobs({
        egressClient,
        isMine: (info) => !isStreamEgress(info),
        unavailable: 'recordingUnavailable',
        pollMs: recording.pollMs,
    });

    function fileOutput(room: string): EncodedFileOutput {
        const filename = `${room}-{time}.${quality.ext}`;
        const output = new EncodedFileOutput({
            fileType: quality.fileType,
            filepath: recording.s3 ? filename : `${recording.localDir}/${filename}`,
        });
        if (recording.s3) output.output = { case: 's3', value: new S3Upload(recording.s3) };
        return output;
    }

    return {
        // Whether an egress is recording the room.
        active: async (room: string): Promise<boolean> => (await jobs.running(room)).length > 0,

        // Resolves once the recorder is actually capturing (status ACTIVE), so the host
        // isn't shown "recording" while egress is still starting or has already failed.
        start: (room: string): Promise<{ egressId: string; active: boolean }> =>
            withRoomLock(room, async () => {
                if ((await jobs.running(room)).length) throw new HttpError(409, 'alreadyRecording');
                let started;
                try {
                    started = await egressClient.startRoomCompositeEgress(
                        room,
                        { file: fileOutput(room) },
                        { layout: recording.layout, ...quality.options },
                    );
                } catch (err) {
                    throw egressError(err, 'recordingUnavailable');
                }
                const info = await jobs.waitFor(
                    started.egressId,
                    (e) => e.status !== EgressStatus.EGRESS_STARTING,
                    startTimeoutMs,
                );
                if (info && FINISHED.has(info.status)) {
                    throw new HttpError(502, 'recordingStartFailed', { values: failureReason(info, 'recorder') });
                }
                const active = info?.status === EgressStatus.EGRESS_ACTIVE;
                if (active) onStarted(info);
                return { egressId: started.egressId, active };
            }),

        // Resolves once the file is finalized, with its location (local path or S3 URL).
        stop: (room: string): Promise<{ stopped: number; files: string[]; finalizing: boolean }> =>
            withRoomLock(room, async () => {
                const active = await jobs.running(room);
                if (!active.length) throw new HttpError(409, 'notRecording');
                try {
                    await Promise.all(active.map((e) => egressClient.stopEgress(e.egressId)));
                } catch (err) {
                    throw egressError(err, 'recordingUnavailable');
                }
                const results = await Promise.all(
                    active.map((e) => jobs.waitFor(e.egressId, (i) => FINISHED.has(i.status), stopTimeoutMs)),
                );
                const files = results
                    .filter((i): i is EgressInfo => i?.status === EgressStatus.EGRESS_COMPLETE)
                    .flatMap(savedFiles);
                const failed = results.find(
                    (i) => i && FINISHED.has(i.status) && i.status !== EgressStatus.EGRESS_COMPLETE,
                );
                if (!files.length && failed) {
                    throw new HttpError(502, 'recordingNotSaved', { values: failureReason(failed, 'recorder') });
                }
                // Still finalizing after the timeout: the file will appear shortly.
                return { stopped: active.length, files, finalizing: !files.length };
            }),
    };
}

export type Recorder = ReturnType<typeof createRecorder>;
