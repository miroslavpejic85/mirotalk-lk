// SPDX-License-Identifier: AGPL-3.0-only
// A site showing the meeting in an iframe (e.g. the support widget's End call) asks it to leave before removing the
// iframe. Removed at once, the page couldn't say goodbye to LiveKit, and the others would still see it in the
// meeting for a while, as if its connection had dropped. Only sites in EMBED_ALLOWED_ORIGINS can show it in an
// iframe, and all they can ask is this.
import { disconnectRoom } from '../../infrastructure/livekit/index.ts';
import { state } from '../../core/state.ts';
import { fieldOf } from '../../common/utils.ts';
import type { EmbedMessage } from '../../../../shared/api.ts';

export function initEmbedLeave(): void {
    if (window.parent === window) return;
    window.addEventListener('message', (e) => {
        if (e.source !== window.parent || fieldOf(e.data, 'type') !== 'mirotalk:leave') return;
        const left: EmbedMessage = { type: 'mirotalk:left' };
        const answer = () => window.parent.postMessage(left, e.origin);
        if (state.room) disconnectRoom(state.room).then(answer, answer);
        else answer();
    });
}
