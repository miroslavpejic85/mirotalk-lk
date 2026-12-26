// SPDX-License-Identifier: AGPL-3.0-only
import {
    CLIENT_RECORDING_MODES,
    NAME_MAX,
    PASSWORD_MAX,
    PASSWORD_MIN,
    ROOM_NAME_MAX,
    TICKET_ROLES,
    isValidPassword,
    isValidRoomName,
    isOneOf,
    recordingExtension,
} from '../shared/constants.ts';
import type { ClientRecordingMode, TicketRole } from '../shared/constants.ts';
import { MODERATION_KEYS, SPOTLIGHT_TYPES, storedModeration } from '../shared/room-meta.ts';
import type { ModerationKey, RoomMeta, Spotlight } from '../shared/room-meta.ts';
import { HttpError } from './errors.ts';
import { fieldsOf } from './util.ts';

// What POST /api/token asks for, checked.
export interface TokenRequestFields {
    room: string;
    name: string;
    password: string;
    hostKey: string;
    identity: string;
    waitingRoom: boolean;
    webinar: boolean;
    moderation: RoomMeta['mod'] | undefined;
    e2ee: boolean;
    // From a join link (services/tickets.ts).
    ticket: string;
}

// Where to stream live (see parseStreamTarget).
export interface StreamTarget {
    url: string;
    host: string;
}

export interface ClientRecordingStart {
    mode: ClientRecordingMode;
    mimeType: string;
}

export function sanitizeName(value: unknown): string {
    if (typeof value !== 'string') return '';
    return value
        .replace(/[\u0000-\u001f\u007f<>]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, NAME_MAX);
}

export const isValidRoom = isValidRoomName;

const optionalString = (value: unknown): string => (typeof value === 'string' ? value : '');

export function parseTokenRequest(input: unknown = {}): TokenRequestFields {
    const body = fieldsOf(input);
    const room = optionalString(body.room).trim();
    const name = sanitizeName(body.name);
    const password = optionalString(body.password);
    const hostKey = optionalString(body.hostKey);
    // The identity of this browser tab's previous session, if any (only honored for the host).
    const identity = optionalString(body.identity).slice(0, 128);
    // Only used when this request starts a new meeting.
    const waitingRoom = body.waitingRoom === true;
    const webinar = body.webinar === true;
    const moderation = storedModeration(fieldsOf(body.moderation));
    const e2ee = body.e2ee === true;
    const ticket = optionalString(body.ticket);

    if (!isValidRoom(room)) throw new HttpError(400, 'roomNameInvalid', { values: { max: ROOM_NAME_MAX } });
    if (!name) throw new HttpError(400, 'nameRequired', { values: { max: NAME_MAX } });
    if (password.length > PASSWORD_MAX) {
        throw new HttpError(400, 'passwordTooLong', { values: { max: PASSWORD_MAX } });
    }
    return { room, name, password, hostKey, identity, waitingRoom, webinar, moderation, e2ee, ticket };
}

// The body's boolean `field`.
export function parseBoolean(body: unknown, field: string): boolean {
    const value = fieldsOf(body)[field];
    if (typeof value !== 'boolean') throw new HttpError(400, 'mustBeBoolean', { values: { field } });
    return value;
}

// The moderation settings to change: { [MODERATION_KEYS]: boolean }, at least one.
export function parseModerationChanges(input: unknown = {}): Partial<Record<ModerationKey, boolean>> {
    const body = fieldsOf(input);
    const changes: Partial<Record<ModerationKey, boolean>> = {};
    for (const key of MODERATION_KEYS) {
        if (key in body) changes[key] = parseBoolean(body, key);
    }
    if (!Object.keys(changes).length) throw new HttpError(400, 'invalidRequest');
    return changes;
}

// The settings of a running meeting the admin API changes, at least one.
export interface MeetingChanges {
    password?: string;
    closed?: boolean;
    waitingRoom?: boolean;
    webinar?: boolean;
    moderation?: Partial<Record<ModerationKey, boolean>>;
}

export function parseMeetingChanges(input: unknown = {}): MeetingChanges {
    const body = fieldsOf(input);
    const changes: MeetingChanges = {};
    if ('password' in body) {
        const { password } = body;
        assertPassword(password, { allowEmpty: true });
        changes.password = password;
    }
    for (const field of ['closed', 'waitingRoom', 'webinar'] as const) {
        if (field in body) changes[field] = parseBoolean(body, field);
    }
    if ('moderation' in body) changes.moderation = parseModerationChanges(body.moderation);
    if (!Object.keys(changes).length) throw new HttpError(400, 'invalidRequest');
    return changes;
}

const isIntegerIn = (value: unknown, min: number, max: number): value is number =>
    typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

const LINK_MIN_SECONDS = 60;
const LINK_MAX_SECONDS = 30 * 24 * 3600;
const LINK_DEFAULT_SECONDS = 24 * 3600;

// A join link to make: { role: TICKET_ROLES, name? (fills in the lobby), expiresIn? (seconds) }.
export function parseLinkRequest(input: unknown = {}): { role: TicketRole; name: string; expiresIn: number } {
    const { role, name, expiresIn = LINK_DEFAULT_SECONDS } = fieldsOf(input);
    if (!isOneOf(TICKET_ROLES, role) || !isIntegerIn(expiresIn, LINK_MIN_SECONDS, LINK_MAX_SECONDS)) {
        throw new HttpError(400, 'invalidRequest');
    }
    return { role, name: sanitizeName(name), expiresIn };
}

// A whole number in a query string, or `fallback` without it.
function parseCount(value: unknown, { min, max, fallback }: { min: number; max: number; fallback: number }): number {
    if (value === undefined) return fallback;
    const count = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
    if (!isIntegerIn(count, min, max)) throw new HttpError(400, 'invalidRequest');
    return count;
}

// Which recordings the admin API lists: `?room=&limit=&offset=`.
export function parseRecordingQuery(input: unknown): { room?: string; limit: number; offset: number } {
    const { room, limit, offset } = fieldsOf(input);
    if (room !== undefined && !isValidRoom(room)) throw new HttpError(400, 'invalidRoomName');
    return {
        ...(room !== undefined ? { room } : {}),
        limit: parseCount(limit, { min: 1, max: 1000, fallback: 100 }),
        offset: parseCount(offset, { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 }),
    };
}

// How long a recording's download link works (`?expiresIn=`, in seconds): an hour unless asked, a week at most.
export const parseDownloadTime = (input: unknown): number =>
    parseCount(fieldsOf(input).expiresIn, { min: 60, max: 7 * 24 * 3600, fallback: 3600 });

// `allowEmpty` permits "" (used to remove a room password).
export function assertPassword(password: unknown, { allowEmpty = false } = {}): asserts password is string {
    if (typeof password === 'string' && ((allowEmpty && password === '') || isValidPassword(password))) return;
    throw new HttpError(400, 'passwordLength', { values: { min: PASSWORD_MIN, max: PASSWORD_MAX } });
}

export function parseIdentity(value: unknown): string {
    if (typeof value !== 'string' || !value || value.length > 128) throw new HttpError(400, 'invalidParticipant');
    return value;
}

// The participant a host action is for (the body's `identity`): anyone but the caller.
export function parseTargetIdentity(body: unknown, callerIdentity: string): string {
    const identity = parseIdentity(fieldsOf(body).identity);
    if (identity === callerIdentity) throw new HttpError(400, 'notYourself');
    return identity;
}

// The spotlight for everyone: { identity, type: SPOTLIGHT_TYPES (default 'camera') }, or null (`identity: null`)
// to clear it.
export function parseSpotlight(input: unknown = {}): Spotlight | null {
    const body = fieldsOf(input);
    if (body.identity === null) return null;
    const identity = parseIdentity(body.identity);
    const type = body.type ?? 'camera';
    if (!isOneOf(SPOTLIGHT_TYPES, type)) throw new HttpError(400, 'invalidRequest');
    return { identity, type };
}

// Waiting room request ids (host) and keys (guest). `message` is an error message key.
export function parseRequestId(value: unknown, message = 'invalidRequest'): string {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new HttpError(400, message);
    return value;
}

export function parseLogin(input: unknown = {}): { username: string; password: string } {
    const body = fieldsOf(input);
    const username = optionalString(body.username).trim();
    const password = optionalString(body.password);
    if (!username || !password || username.length > 64 || password.length > 256) {
        throw new HttpError(400, 'credentialsRequired');
    }
    return { username, password };
}

const STREAM_URL_MAX = 1024;
const STREAM_KEY_MAX = 512;

// Where to stream live: `url` is the platform's RTMP(S) server URL and `key` the stream key, added as the URL's
// last part (or `url` alone, with the key in it). Returns { url, host }: `host` as a resolver reads it
// ("2130706433" is 127.0.0.1), for streaming.checkHost.
export function parseStreamTarget(input: unknown = {}): StreamTarget {
    const body = fieldsOf(input);
    const server = optionalString(body.url).trim();
    const key = optionalString(body.key).trim();
    if (key.length > STREAM_KEY_MAX || /[\s\u0000-\u001f\u007f]/.test(key))
        throw new HttpError(400, 'streamKeyInvalid');
    const url = key ? `${server.replace(/\/+$/, '')}/${key}` : server;
    const parsed = url.length <= STREAM_URL_MAX && !/[\s\u0000-\u001f\u007f]/.test(url) ? URL.parse(url) : null;
    const valid =
        parsed &&
        /^rtmps?:$/.test(parsed.protocol) &&
        parsed.pathname.length > 1 &&
        !parsed.username &&
        !parsed.password &&
        !parsed.hash;
    const host = valid ? URL.parse(url.replace(/^rtmps?:/i, 'http:'))?.hostname : '';
    if (!host) throw new HttpError(400, 'streamUrlInvalid');
    return { url, host: host.replace(/^\[|\]$/g, '') };
}

// Starting an in-browser recording: { mode: CLIENT_RECORDING_MODES, mimeType: the MediaRecorder format }.
// Modes that upload need uploads to be enabled (CLIENT_RECORDING_UPLOADS).
export function parseClientRecordingStart(input: unknown = {}, { uploads = false } = {}): ClientRecordingStart {
    const body = fieldsOf(input);
    const mode = body.mode ?? 'local';
    if (!isOneOf(CLIENT_RECORDING_MODES, mode)) throw new HttpError(400, 'invalidRequest');
    if (mode !== 'local' && !uploads) throw new HttpError(503, 'recordingUploadsDisabled');
    const mimeType = optionalString(body.mimeType).slice(0, 100);
    if (!recordingExtension(mimeType)) throw new HttpError(400, 'recordingFormatUnsupported');
    return { mode, mimeType };
}

// Limits of the captions agent's transcript report (agent/main.py keeps its transcript within them).
export const TRANSCRIPT_LIMITS = Object.freeze({ lines: 10_000, text: 1000, name: 128, summary: 4000 });
const TRANSCRIPT_REASONS = ['captions_off', 'meeting_ended'] as const;

const isoTime = (value: unknown): string => {
    const time = typeof value === 'string' ? Date.parse(value) : NaN;
    if (Number.isNaN(time)) throw new HttpError(400, 'invalidRequest');
    return new Date(time).toISOString();
};

const boundedString = (value: unknown, max: number): string => {
    if (typeof value !== 'string' || value.length > max) throw new HttpError(400, 'invalidRequest');
    return value;
};

// The captions agent's report of what was said while captions were on (POST /api/webhooks/transcript), checked.
export function parseTranscriptReport(input: unknown) {
    const body = fieldsOf(input);
    const room = optionalString(body.room);
    const sid = optionalString(body.sid).slice(0, 64) || null;
    const reason = body.reason;
    const summary = body.summary === null || body.summary === undefined ? null : body.summary;
    if (!isValidRoom(room) || !isOneOf(TRANSCRIPT_REASONS, reason) || !Array.isArray(body.lines)) {
        throw new HttpError(400, 'invalidRequest');
    }
    if (body.lines.length > TRANSCRIPT_LIMITS.lines) throw new HttpError(400, 'invalidRequest');
    const lines = body.lines.map((value: unknown) => {
        const line = fieldsOf(value);
        return {
            identity: parseIdentity(line.identity),
            name: boundedString(line.name, TRANSCRIPT_LIMITS.name),
            text: boundedString(line.text, TRANSCRIPT_LIMITS.text),
            at: isoTime(line.at),
        };
    });
    return {
        room: { name: room, sid },
        transcript: {
            reason,
            startedAt: isoTime(body.startedAt),
            endedAt: isoTime(body.endedAt),
            lines,
            summary: summary === null ? null : boundedString(summary, TRANSCRIPT_LIMITS.summary) || null,
        },
    };
}
