// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from 'node:crypto';
import { AccessToken, RoomConfiguration, TrackSource } from 'livekit-server-sdk';
import type { ConnectionCheckInfo } from '../../../shared/api.ts';

// Each run of the lobby's network check gets its own throwaway LiveKit room. The "." makes these invalid meeting
// names (ROOM_NAME_RE), so they can never clash with a meeting, and they're left out of webhooks and metrics.
export const CHECK_ROOM_PREFIX = 'netcheck.';

export const isCheckRoom = (name: unknown): boolean => typeof name === 'string' && name.startsWith(CHECK_ROOM_PREFIX);

// Tokens for the network check: join a fresh room and publish a test video stream, nothing else.
// Nobody else can join that room, so the token can't be used to send media to anyone.
export interface CheckTokenIssuerOptions {
    livekitUrl: string;
    apiKey: string;
    apiSecret: string;
    ttl?: string;
}

export function createCheckTokenIssuer({
    livekitUrl,
    apiKey,
    apiSecret,
    ttl = '10m',
}: CheckTokenIssuerOptions): () => Promise<ConnectionCheckInfo> {
    return async function issueCheckToken() {
        const id = randomBytes(8).toString('hex');
        const at = new AccessToken(apiKey, apiSecret, { identity: `netcheck-${id}`, ttl });
        at.addGrant({
            room: `${CHECK_ROOM_PREFIX}${id}`,
            roomJoin: true,
            canPublish: true,
            canPublishSources: [TrackSource.CAMERA],
            canSubscribe: false,
            canPublishData: false,
            canUpdateOwnMetadata: false,
        });
        // Close the room soon after the check leaves it, rather than after the meetings' empty_timeout.
        at.roomConfig = new RoomConfiguration({ emptyTimeout: 30, departureTimeout: 5 });
        return { url: livekitUrl, token: await at.toJwt() };
    };
}
