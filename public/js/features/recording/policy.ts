// SPDX-License-Identifier: AGPL-3.0-only
import type { ClientRecordingQuality } from '../../../../shared/constants.ts';

// The numbers behind recording in the host's browser, in one place: they trade picture and sound quality
// against memory, disk space and bandwidth, and decide how patiently the server is waited for.
export const RECORDING_POLICY = Object.freeze({
    // A piece of the recording is handed to the store and the uploader this often. It is also about the most
    // that is lost when the tab closes unexpectedly.
    timesliceMs: 2_000,
    // How much may wait to be uploaded (in memory) while recording before the rest is uploaded from disk instead.
    maxUploadBacklogBytes: 200 * 1024 * 1024,
    // Waits between tries to tell the server the recording ended, while it or the network is briefly unavailable.
    endRetryDelaysMs: Object.freeze([1_000, 3_000, 10_000]),
    // The server answers once the recorder is capturing or the file is saved (up to ~30s); this is a safety net.
    pendingTimeoutMs: 60_000,
    // The browser reads a downloaded file in the background, so its object URL is kept this long.
    downloadUrlLifetimeMs: 60_000,
});

// The picture's size and frame rate, and MediaRecorder's target bitrates in bits per second (a meeting where little
// moves takes less).
export interface RecordingQuality {
    width: number;
    height: number;
    fps: number;
    videoBitsPerSecond: number;
    audioBitsPerSecond: number;
}

// CLIENT_RECORDING_QUALITY. The lower ones are for small files and hosts who upload over a slow connection.
export const RECORDING_QUALITY: Readonly<Record<ClientRecordingQuality, RecordingQuality>> = Object.freeze({
    '360p': { width: 640, height: 360, fps: 20, videoBitsPerSecond: 350_000, audioBitsPerSecond: 64_000 },
    '480p': { width: 854, height: 480, fps: 20, videoBitsPerSecond: 600_000, audioBitsPerSecond: 64_000 },
    '720p': { width: 1280, height: 720, fps: 30, videoBitsPerSecond: 2_500_000, audioBitsPerSecond: 128_000 },
});
