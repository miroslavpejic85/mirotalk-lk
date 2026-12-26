// SPDX-License-Identifier: AGPL-3.0-only
// Saved recordings, for the admin API: listing, downloading and deleting them, wherever they are (on disk, S3 or both:
// a recording that couldn't be uploaded to S3 stays on disk).
import fs from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from '../errors.ts';
import { createLogger } from '../logger.ts';
import { fieldOf } from '../util.ts';
import { isValidRoom } from '../validation.ts';
import type { Readable } from 'node:stream';
import type { Logger } from '../logger.ts';
import type { Signer } from './host-auth.ts';

// A recording as a storage lists it.
export interface StoredFile {
    file: string;
    size: number;
}

// What to send for a download: a file on this server's disk, or a stream with the headers that go with it.
export type RecordingContent =
    { path: string } | { stream: Readable; status: 200 | 206; headers: Record<string, string> };

export interface RecordingStorage {
    name: 'local' | 's3';
    // The files whose name starts with `prefix`.
    list(prefix: string): Promise<StoredFile[]>;
    find(file: string): Promise<StoredFile | null>;
    // `range` is the request's Range header.
    open(file: string, range?: string): Promise<RecordingContent>;
    remove(file: string): Promise<void>;
}

export interface RecordingFile extends StoredFile {
    room: string;
    method: 'server' | 'client';
    startedAt: string;
    storage: RecordingStorage['name'];
}

// The names the app gives recordings: <room>-<UTC time>.<ext> on the server (recording.ts), and with 6 more characters
// from a browser (recording-uploads.ts). Nothing else is listed, read or deleted, so other files in the folder or
// bucket are safe, and a name can never lead out of it.
const NAME_RE = /^(.+)-(\d{4}-\d{2}-\d{2})T(\d{2})(\d{2})(\d{2})(-[a-f0-9]{6})?\.(?:mp4|webm|ogg)$/;

export function parseRecordingName(file: string): Pick<RecordingFile, 'room' | 'method' | 'startedAt'> | null {
    const [, room, date, hours, minutes, seconds, upload] = NAME_RE.exec(file) ?? [];
    const startedAt = new Date(`${date}T${hours}:${minutes}:${seconds}Z`);
    if (!isValidRoom(room) || Number.isNaN(startedAt.getTime())) return null;
    return { room, method: upload ? 'client' : 'server', startedAt: startedAt.toISOString() };
}

const isMissing = (err: unknown): boolean => fieldOf(err, 'code') === 'ENOENT';

// Recordings in `dir`. LiveKit Egress writes there too when it runs on this server (docker-compose.yml).
export function createDiskRecordings(dir: string): RecordingStorage {
    async function find(file: string): Promise<StoredFile | null> {
        try {
            const stat = await fs.lstat(path.join(dir, file));
            return stat.isFile() ? { file, size: stat.size } : null;
        } catch (err) {
            if (isMissing(err)) return null;
            throw err;
        }
    }

    return {
        name: 'local',
        async list(prefix) {
            const names = await fs.readdir(dir).catch((err: unknown) => {
                if (isMissing(err)) return [];
                throw err;
            });
            const recordings = names.filter((name) => name.startsWith(prefix) && parseRecordingName(name));
            return (await Promise.all(recordings.map(find))).filter((f) => f !== null);
        },
        find,
        open: (file) => Promise.resolve({ path: path.join(dir, file) }),
        remove: (file) => fs.rm(path.join(dir, file), { force: true }),
    };
}

// `storages` in the order they're looked in. `signer` signs download links, which work without the admin key until
// they expire, so they can be given to people.
export function createRecordingFiles({
    storages,
    signer,
    logger: log = createLogger('recording-files'),
}: {
    storages: readonly RecordingStorage[];
    signer: Signer<{ file: string }>;
    logger?: Logger;
}) {
    async function call<T>(fn: () => Promise<T>): Promise<T> {
        try {
            return await fn();
        } catch (err) {
            if (err instanceof HttpError) throw err;
            log.error('Could not access the saved recordings', { error: err });
            throw new HttpError(503, 'recordingUnavailable');
        }
    }

    const describe = (storage: RecordingStorage, stored: StoredFile): RecordingFile | null => {
        const parsed = parseRecordingName(stored.file);
        return parsed && { ...stored, ...parsed, storage: storage.name };
    };

    async function locate(file: string): Promise<{ storage: RecordingStorage; recording: RecordingFile }> {
        for (const storage of parseRecordingName(file) ? storages : []) {
            const stored = await call(() => storage.find(file));
            const recording = stored && describe(storage, stored);
            if (recording) return { storage, recording };
        }
        throw new HttpError(404, 'notFound');
    }

    return {
        // The newest first, `limit` of them from `offset` on; `total` is how many there are.
        async list({ room, limit, offset }: { room?: string; limit: number; offset: number }) {
            const found = new Map<string, RecordingFile>();
            for (const storage of storages) {
                for (const stored of await call(() => storage.list(room ? `${room}-` : ''))) {
                    const recording = describe(storage, stored);
                    if (!recording || found.has(stored.file) || (room && recording.room !== room)) continue;
                    found.set(stored.file, recording);
                }
            }
            const sorted = [...found.values()].sort(
                (a, b) => b.startedAt.localeCompare(a.startedAt) || a.file.localeCompare(b.file),
            );
            return { recordings: sorted.slice(offset, offset + limit), total: sorted.length };
        },

        get: async (file: string): Promise<RecordingFile> => (await locate(file)).recording,

        // From every storage that has it.
        async remove(file: string): Promise<void> {
            await locate(file);
            await call(() => Promise.all(storages.map((storage) => storage.remove(file))));
            log.info('Recording deleted', { file });
        },

        downloadToken: (file: string, maxAgeSec: number): string => signer.seal({ file }, maxAgeSec),

        async download(file: string, token: string, range?: string): Promise<RecordingContent> {
            if (signer.open(token)?.file !== file) throw new HttpError(403, 'invalidToken');
            const { storage } = await locate(file);
            return call(() => storage.open(file, range));
        },
    };
}

export type RecordingFiles = ReturnType<typeof createRecordingFiles>;
