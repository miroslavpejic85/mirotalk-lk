// SPDX-License-Identifier: AGPL-3.0-only
// The meeting lock: hosts and co-hosts close the meeting with a switch in the Room access dialog, so nobody new can
// join, password or not, until they open it again. Everyone sees the Locked tag meanwhile. Not the room password
// (lock.ts).
import { isRoomClosed, parseRoomMeta } from '../../../../shared/room-meta.ts';
import { hostAction } from '../../infrastructure/api.ts';
import type { Room } from '../../infrastructure/livekit/index.ts';
import { els } from '../../common/dom.ts';
import { t } from '../../common/i18n.ts';
import { setState, state } from '../../core/state.ts';
import { toast } from '../../common/ui/toast.ts';
import { errorMessage, guarded } from '../../common/utils.ts';

export const roomClosed = (room: Room | null | undefined): boolean => isRoomClosed(parseRoomMeta(room?.metadata));

export function setClosed(on: boolean): void {
    els.roomClosed.hidden = !on;
    els.meetingLockToggle.checked = on;
    setState({ closed: on });
}

function closeMeeting(enabled: boolean): Promise<void> {
    return guarded('meeting-lock', async () => {
        els.meetingLockToggle.disabled = true;
        try {
            const { closed } = await hostAction(state.token, 'close', { enabled });
            setClosed(closed);
            toast(t(closed ? 'room:meetingLock.locked' : 'room:meetingLock.unlocked'), 'info', 5000);
        } catch (err) {
            els.meetingLockToggle.checked = state.closed;
            toast(errorMessage(err), 'error');
        } finally {
            els.meetingLockToggle.disabled = false;
        }
    });
}

export function initMeetingLock(): void {
    els.meetingLockToggle.addEventListener('change', () => void closeMeeting(els.meetingLockToggle.checked));
}
