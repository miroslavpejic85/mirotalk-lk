// SPDX-License-Identifier: AGPL-3.0-only
// The meeting page around the stage: showing it in place of the lobby, its title and room name, the participant
// count and the connection status (reconnecting, unstable).
import { ConnectionQuality } from '../../infrastructure/livekit/index.ts';
import type { Participant } from '../../infrastructure/livekit/index.ts';
import { els } from '../../common/dom.ts';
import { locale, setI18n, t } from '../../common/i18n.ts';
import { state } from '../../core/state.ts';
import { toast } from '../../common/ui/toast.ts';
import { formatNumber, remotePeople } from '../../common/utils.ts';

export const APP_TITLE = 'MiroTalk LK';

export function setStatus(key: string): void {
    if (key) setI18n(els.connectionStatus, key);
    els.connectionStatus.hidden = !key;
}

export function updateCount(): void {
    if (!state.room) return;
    els.participantCount.textContent = formatNumber(remotePeople(state.room).length + 1, locale());
}

// The address bar shows the room's link; its fragment (an end-to-end encrypted meeting's key) stays.
export function showRoom(roomName: string): void {
    history.replaceState(null, '', `${location.pathname}?room=${encodeURIComponent(roomName)}${location.hash}`);
    document.title = `${roomName} · ${APP_TITLE}`;
    els.roomName.textContent = roomName;
    els.barRoom.textContent = roomName;
    els.lobby.hidden = true;
    els.room.hidden = false;
}

export function hideRoom(): void {
    setStatus('');
    els.startAudio.hidden = true;
    els.room.hidden = true;
    els.lobby.hidden = false;
    document.title = APP_TITLE;
}

export const showReconnecting = (): void => setStatus('room:connection.reconnecting');

export function showReconnected(): void {
    setStatus('');
    toast(t('room:connection.reconnected'));
}

// Your own connection getting poor is worth telling; everyone's quality shows on their tile.
export function warnIfUnstable(quality: ConnectionQuality, p: Participant): void {
    if (p.isLocal && quality === ConnectionQuality.Poor) toast(t('room:connection.unstable'), 'error');
}
