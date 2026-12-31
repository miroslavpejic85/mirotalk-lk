// SPDX-License-Identifier: AGPL-3.0-only
// Sharing a video file: it plays here and goes out as your screen share, with its sound. So everyone sees it like a
// shared screen (tiles, spotlight, drawing, recordings), the host's screen sharing rules apply, and turning the screen
// share off stops it. It stops by itself when the video ends.
import { t } from '../../common/i18n.ts';
import {
    localScreenShareTrack,
    onRoomMediaChanged,
    publishAsScreenShare,
    setScreenShare,
} from '../../infrastructure/livekit/index.ts';
import type { Room } from '../../infrastructure/livekit/index.ts';

// Chrome and Edge capture a <video> itself (HTMLMediaElement.captureStream). Checked on the prototype: a type guard
// on the video would narrow it to `never` in the canvas fallback.
const canCapture = (): boolean => 'captureStream' in HTMLMediaElement.prototype;

export const fileShareSupported = (): boolean =>
    typeof AudioContext === 'function' &&
    ('captureStream' in HTMLMediaElement.prototype || 'requestVideoFrameCallback' in HTMLVideoElement.prototype);

// Stops the file being shared: set while one is.
let stopCurrent: (() => void) | null = null;

export function stopFileShare(): void {
    stopCurrent?.();
}

// The pictures of the files shared, to tell them from a real screen.
const filePictures = new WeakSet<MediaStreamTrack>();

// Whether your screen share is a video file.
export function isSharingFile(room: Room | null | undefined): boolean {
    const track = localScreenShareTrack(room);
    return Boolean(track && filePictures.has(track));
}

// The picture of the playing video. Elsewhere (Safari, Firefox) it's drawn on a canvas at each new frame, which
// the browser may slow down while the tab is in the background.
function capturePicture(video: HTMLVideoElement): { track: MediaStreamTrack; stop: () => void } {
    if (canCapture()) {
        const stream = video.captureStream();
        // Its sound goes out through Web Audio instead (see shareVideoFile).
        stream.getAudioTracks().forEach((track) => track.stop());
        const [track] = stream.getVideoTracks();
        return { track, stop: () => track.stop() };
    }
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    let frame = 0;
    const draw = () => {
        if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
        }
        ctx?.drawImage(video, 0, 0);
        frame = video.requestVideoFrameCallback(draw);
    };
    draw();
    const [track] = canvas.captureStream().getVideoTracks();
    return {
        track,
        stop: () => {
            video.cancelVideoFrameCallback(frame);
            track.stop();
        },
    };
}

function loadVideo(video: HTMLVideoElement, url: string): Promise<void> {
    return new Promise((resolve, reject) => {
        video.addEventListener('loadeddata', () => resolve(), { once: true });
        video.addEventListener('error', () => reject(new Error(t('room:controls.shareFileUnplayable'))), {
            once: true,
        });
        video.src = url;
    });
}

// Plays `file` and publishes it as your screen share (stop any other screen share first).
export async function shareVideoFile(room: Room, file: File): Promise<void> {
    stopFileShare();
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.playsInline = true;
    let stopped = false;
    const cleanups: (() => void)[] = [];
    // Runs `fn` when the share stops, or now if it already has (e.g. you left while it was starting).
    const onStop = (fn: () => void) => (stopped ? fn() : cleanups.push(fn));
    const stop = () => {
        stopped = true;
        if (stopCurrent === stop) stopCurrent = null;
        cleanups.splice(0).forEach((fn) => fn());
    };
    stopCurrent = stop;
    onStop(() => {
        video.pause();
        video.removeAttribute('src');
        video.load();
        URL.revokeObjectURL(url);
    });
    let shared: MediaStreamTrack | undefined;
    const ours = () => Boolean(shared) && localScreenShareTrack(room) === shared;
    try {
        await loadVideo(video, url);
        // Audio files have no picture to share.
        if (!video.videoWidth) throw new Error(t('room:controls.shareFileUnplayable'));
        // The sound goes both to the meeting and to your speakers, so you hear what you share.
        const audio = new AudioContext();
        onStop(() => void audio.close());
        const source = audio.createMediaElementSource(video);
        const out = audio.createMediaStreamDestination();
        source.connect(out);
        source.connect(audio.destination);
        await audio.resume();
        await video.play();
        if (stopped) return;
        const picture = capturePicture(video);
        onStop(picture.stop);
        shared = picture.track;
        filePictures.add(shared);
        await publishAsScreenShare(room, picture.track, out.stream.getAudioTracks()[0]);
        if (stopped) {
            if (ours()) await setScreenShare(room, false).catch(() => {});
            return;
        }
        // Anything else that ends the screen share (its button, the host, a webinar's audience) stops the file.
        onStop(onRoomMediaChanged(room, () => ours() || stop()));
        video.addEventListener(
            'ended',
            () => {
                if (ours()) setScreenShare(room, false).catch(stop);
                else stop();
            },
            { once: true },
        );
    } catch (err) {
        stop();
        // E.g. the picture went out but not its sound.
        if (ours()) await setScreenShare(room, false).catch(() => {});
        throw err;
    }
}
