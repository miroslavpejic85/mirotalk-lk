// SPDX-License-Identifier: AGPL-3.0-only
// The meeting lock: hosts and co-hosts close the meeting with the 🔒 button in its header (orange while it's
// locked), so nobody new can join, password or not, until they open it again. Not the room password (lock.ts).
import { isRoomClosed, parseRoomMeta } from '../../../../shared/room-meta.ts';
import { hostAction } from '../../infrastructure/api.ts';
import type { Room } from '../../infrastructure/livekit/index.ts';
import { els } from '../../common/dom.ts';
import { setI18n, t } from '../../common/i18n.ts';
import { state } from '../../core/state.ts';
import { toast } from '../../common/ui/toast.ts';
import { runButtonAction } from './actions.ts';

let closed = false;

export const roomClosed = (room: Room | null | undefined): boolean => isRoomClosed(parseRoomMeta(room?.metadata));

export function setClosed(on: boolean): void {
    closed = on;
    els.roomClose.classList.toggle('locked', on);
    // The button is named after what it does.
    const key = on ? 'room:meetingLock.unlock' : 'room:meetingLock.lock';
    setI18n(els.roomClose, `[title]${key};[aria-label]${key}`);
}

function toggleClosed(): Promise<void> {
    const enabled = !closed;
    return runButtonAction(
        els.roomClose,
        'meeting-lock',
        () => hostAction(state.token, 'close', { enabled }),
        (result) => {
            setClosed(result.closed);
            toast(t(result.closed ? 'room:meetingLock.locked' : 'room:meetingLock.unlocked'), 'info', 5000);
        },
    );
}

export function initMeetingLock(): void {
    els.roomClose.addEventListener('click', () => void toggleClosed());
}
