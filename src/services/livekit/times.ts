// SPDX-License-Identifier: AGPL-3.0-only
// LiveKit's times as dates. Room.creationTime and WebhookEvent.createdAt are in seconds, egress times in nanoseconds.
import type { ParticipantInfo } from 'livekit-server-sdk';

// LiveKit's numbers (protobuf int64 are bigints).
type LivekitTime = bigint | number | undefined;

export const fromSeconds = (s: LivekitTime): Date | null => (Number(s) > 0 ? new Date(Number(s) * 1000) : null);
export const fromNanos = (ns: LivekitTime): Date | null =>
    ns !== undefined && Number(ns) > 0 ? new Date(Number(BigInt(ns) / 1_000_000n)) : null;

// ParticipantInfo.joinedAtMs is newer than joinedAt (seconds); older LiveKit servers send only the latter.
export const joinedAtOf = (p: Pick<ParticipantInfo, 'joinedAt' | 'joinedAtMs'>): Date | null =>
    Number(p.joinedAtMs) > 0 ? new Date(Number(p.joinedAtMs)) : fromSeconds(p.joinedAt);
