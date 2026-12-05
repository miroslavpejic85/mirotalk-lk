// SPDX-License-Identifier: AGPL-3.0-only
// The lobby's microphone check: while the microphone is on, its icon fills up green with your voice, so you
// know it hears you before you join. It listens in the page only; joining stops it before the meeting's own microphone.
import { watchAudioLevel } from './audio-level.ts';
import type { AudioLevel } from './audio-level.ts';
import { deviceOption, stopStream } from './devices.ts';
import { els } from '../../common/dom.ts';
import { meterLevel } from '../../common/utils.ts';
import { state } from '../../core/state.ts';

const SAMPLE_MS = 100;

let meter: { stream: MediaStream; level: AudioLevel; timer: number } | null = null;
let meterSeq = 0;

function showLevel(value: number) {
    els.previewMic.style.setProperty('--mic-level', value.toFixed(2));
}

const inLobby = () => state.micOn && els.room.hidden;

export async function startPreviewMic(): Promise<void> {
    stopPreviewMic();
    const seq = meterSeq;
    if (!inLobby() || !navigator.mediaDevices?.getUserMedia) return;
    try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: await deviceOption('audioinput') });
        const [track] = stream.getAudioTracks();
        if (seq !== meterSeq || !inLobby() || !track) {
            stopStream(stream);
            return;
        }
        const level = watchAudioLevel(track);
        const timer = setInterval(() => showLevel(meterLevel(level.read())), SAMPLE_MS);
        meter = { stream, level, timer };
    } catch (err) {
        // Joining asks for the microphone again and says what's wrong; the check just doesn't show.
        console.warn('Microphone check failed', err);
    }
}

export function stopPreviewMic(): void {
    meterSeq++;
    if (!meter) return;
    clearInterval(meter.timer);
    meter.level.close();
    stopStream(meter.stream);
    meter = null;
    showLevel(0);
}
