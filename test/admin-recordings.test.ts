// SPDX-License-Identifier: AGPL-3.0-only
// Saved recordings through the admin API (src/services/recording-files.ts), on disk and in S3.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { parseRecordingName } from '../src/services/recording-files.ts';
import { at, config, fakeRoomService, withApp } from './helpers.ts';
import type { Config } from '../src/config/load.ts';

const KEY = 'admin-key-0123456789-0123456789-0123';
const SERVER_FILE = 'math-1-2026-01-02T100000.mp4';
const CLIENT_FILE = 'math-2026-01-01T093000-abc123.webm';

function recordingsDir(t: TestContext, files: Record<string, string> = {}): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirotalk-admin-rec-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
    return dir;
}

const adminConfig = (dir: string, s3: Config['recording']['s3'] = null): Config => ({
    ...config,
    admin: { apiKey: KEY },
    clientRecording: { ...config.clientRecording, dir },
    recording: { ...config.recording, s3 },
});

const callerFor =
    (base: string) =>
    async (method: string, url: string): Promise<{ status: number; json: Record<string, unknown> }> => {
        const res = await fetch(`${base}/api/admin/recordings${url}`, {
            method,
            headers: { Authorization: `Bearer ${KEY}` },
        });
        return { status: res.status, json: await res.json() };
    };

const filesIn = (json: Record<string, unknown>): unknown[] =>
    Array.isArray(json.recordings) ? json.recordings.map((r) => at(r, 'file')) : [];

test('recording names: the room, who recorded it and when; anything else is not a recording', () => {
    assert.deepEqual(parseRecordingName(SERVER_FILE), {
        room: 'math-1',
        method: 'server',
        startedAt: '2026-01-02T10:00:00.000Z',
    });
    assert.equal(parseRecordingName(CLIENT_FILE)?.method, 'client');
    assert.equal(parseRecordingName(CLIENT_FILE)?.room, 'math');
    for (const other of [
        'notes.txt',
        'EG_abc.json',
        `${CLIENT_FILE}.part`,
        'math-2026-99-99T093000.mp4',
        `../${SERVER_FILE}`,
        `uploads-in-progress/${SERVER_FILE}`,
        '2026-01-02T100000.mp4',
    ]) {
        assert.equal(parseRecordingName(other), null, other);
    }
});

test('lists, downloads and deletes recordings on disk, and touches nothing else there', async (t) => {
    const dir = recordingsDir(t, {
        [SERVER_FILE]: '0123456789',
        [CLIENT_FILE]: 'webm',
        [`${CLIENT_FILE}.part`]: 'x',
        'secret.txt': 'x',
    });
    await withApp(adminConfig(dir), { roomService: fakeRoomService() }, async (_post, { base }) => {
        const call = callerFor(base);
        assert.equal((await fetch(`${base}/api/admin/recordings`)).status, 401);

        const all = await call('GET', '');
        assert.equal(all.json.total, 2);
        assert.deepEqual(filesIn(all.json), [SERVER_FILE, CLIENT_FILE]);
        assert.deepEqual(at(all.json, 'recordings', 0), {
            file: SERVER_FILE,
            size: 10,
            room: 'math-1',
            method: 'server',
            startedAt: '2026-01-02T10:00:00.000Z',
            storage: 'local',
        });
        // "math" isn't "math-1".
        assert.deepEqual(filesIn((await call('GET', '?room=math')).json), [CLIENT_FILE]);
        const second = (await call('GET', '?limit=1&offset=1')).json;
        assert.deepEqual(filesIn(second), [CLIENT_FILE]);
        assert.equal(second.total, 2);
        for (const bad of ['?limit=0', '?limit=x', '?offset=-1', '?room=a/b']) {
            assert.equal((await call('GET', bad)).status, 400, bad);
        }

        const { downloadUrl } = (await call('GET', `/${SERVER_FILE}`)).json;
        const url = String(downloadUrl);
        const whole = await fetch(url);
        assert.equal(whole.status, 200);
        assert.equal(whole.headers.get('content-type'), 'video/mp4');
        assert.match(whole.headers.get('content-disposition') ?? '', /^attachment; filename=math-1-/);
        assert.equal(whole.headers.get('cross-origin-resource-policy'), 'cross-origin');
        assert.equal(await whole.text(), '0123456789');
        const part = await fetch(url, { headers: { Range: 'bytes=2-4' } });
        assert.equal(part.status, 206);
        assert.equal(await part.text(), '234');
        const beyond = await fetch(url, { headers: { Range: 'bytes=50-' } });
        assert.equal(beyond.status, 416);
        assert.match(beyond.headers.get('content-type') ?? '', /json/);

        // A link opens its own recording only.
        assert.equal((await fetch(url.replace(SERVER_FILE, CLIENT_FILE))).status, 403);
        assert.equal((await fetch(url.split('?')[0])).status, 403);
        assert.equal((await fetch(url.replace(SERVER_FILE, 'secret.txt'))).status, 403);

        for (const other of ['secret.txt', `${CLIENT_FILE}.part`, encodeURIComponent(`../${SERVER_FILE}`)]) {
            assert.equal((await call('GET', `/${other}`)).status, 404, other);
            assert.equal((await call('DELETE', `/${other}`)).status, 404, other);
        }
        assert.equal((await call('DELETE', `/${SERVER_FILE}`)).status, 200);
        assert.equal((await call('DELETE', `/${SERVER_FILE}`)).status, 404);
        assert.equal((await fetch(url)).status, 404);
        assert.deepEqual(fs.readdirSync(dir).sort(), [CLIENT_FILE, `${CLIENT_FILE}.part`, 'secret.txt'].sort());
    });
});

test('download links expire', async (t) => {
    const dir = recordingsDir(t, { [SERVER_FILE]: 'mp4' });
    await withApp(adminConfig(dir), { roomService: fakeRoomService() }, async (_post, { base }) => {
        const call = callerFor(base);
        assert.equal((await call('GET', `/${SERVER_FILE}?expiresIn=5`)).status, 400);
        const { downloadUrl } = (await call('GET', `/${SERVER_FILE}?expiresIn=120`)).json;
        assert.equal((await fetch(String(downloadUrl))).status, 200);
        t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 121_000 });
        assert.equal((await fetch(String(downloadUrl))).status, 403);
    });
});

// Enough of S3 for the recordings (path-style: /<bucket>/<key>), one object per page of a listing.
async function fakeBucket(t: TestContext, initial: Record<string, string>) {
    const objects = new Map(Object.entries(initial));
    const state = { down: false };
    const server = http.createServer((req, res) => {
        const url = new URL(req.url ?? '', 'http://s3');
        const key = decodeURIComponent(url.pathname.replace(/^\/meetings\/?/, ''));
        const xml = (status: number, body: string) =>
            res.writeHead(status, { 'Content-Type': 'application/xml' }).end(req.method === 'HEAD' ? '' : body);
        if (state.down) return xml(403, '<Error><Code>AccessDenied</Code></Error>');
        if (!key) {
            const prefix = url.searchParams.get('prefix') ?? '';
            const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && !k.includes('/')).sort();
            const from = Number(url.searchParams.get('continuation-token') ?? 0);
            const more = from + 1 < keys.length;
            const contents = keys
                .slice(from, from + 1)
                .map((k) => `<Contents><Key>${k}</Key><Size>${objects.get(k)?.length}</Size></Contents>`);
            return xml(
                200,
                `<ListBucketResult>${contents.join('')}<IsTruncated>${more}</IsTruncated>` +
                    `${more ? `<NextContinuationToken>${from + 1}</NextContinuationToken>` : ''}</ListBucketResult>`,
            );
        }
        const body = objects.get(key);
        if (req.method === 'DELETE') {
            objects.delete(key);
            return res.writeHead(204).end();
        }
        if (body === undefined) return xml(404, '<Error><Code>NoSuchKey</Code></Error>');
        const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
        if (range && Number(range[1]) >= body.length) return xml(416, '<Error><Code>InvalidRange</Code></Error>');
        const sent = range ? body.slice(Number(range[1]), Number(range[2]) + 1) : body;
        res.writeHead(range ? 206 : 200, {
            'Content-Length': sent.length,
            ETag: '"etag"',
            ...(range ? { 'Content-Range': `bytes ${range[1]}-${range[2]}/${body.length}` } : {}),
        });
        return res.end(req.method === 'HEAD' ? '' : sent);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    assert(address && typeof address !== 'string');
    const s3 = {
        bucket: 'meetings',
        region: 'eu-west-1',
        endpoint: `http://127.0.0.1:${address.port}`,
        accessKey: 'AKIDEXAMPLE',
        secret: 'secret-example',
        forcePathStyle: true,
    };
    return { objects, state, s3 };
}

test('with S3, recordings come from the bucket, and from the disk those that could not be uploaded', async (t) => {
    const { objects, state, s3 } = await fakeBucket(t, {
        [SERVER_FILE]: '0123456789',
        'math-2026-01-03T080000.ogg': 'ogg',
        'backup.zip': 'x',
        'uploads-in-progress/x/0000000': 'x',
    });
    // Also left on this server's disk: listed once, and deleted from both.
    const dir = recordingsDir(t, { [CLIENT_FILE]: 'webm', [SERVER_FILE]: '0123456789' });
    await withApp(adminConfig(dir, s3), { roomService: fakeRoomService() }, async (_post, { base }) => {
        const call = callerFor(base);
        const { json } = await call('GET', '');
        assert.deepEqual(filesIn(json), ['math-2026-01-03T080000.ogg', SERVER_FILE, CLIENT_FILE]);
        assert.equal(at(json, 'recordings', 1, 'storage'), 's3');
        assert.equal(at(json, 'recordings', 2, 'storage'), 'local');

        const url = String((await call('GET', `/${SERVER_FILE}`)).json.downloadUrl);
        const whole = await fetch(url);
        assert.equal(whole.headers.get('content-length'), '10');
        assert.equal(whole.headers.get('content-type'), 'video/mp4');
        assert.equal(await whole.text(), '0123456789');
        const part = await fetch(url, { headers: { Range: 'bytes=2-4' } });
        assert.equal(part.status, 206);
        assert.equal(part.headers.get('content-range'), 'bytes 2-4/10');
        assert.equal(await part.text(), '234');
        assert.equal((await fetch(url, { headers: { Range: 'bytes=50-60' } })).status, 416);
        const head = await fetch(url, { method: 'HEAD' });
        assert.equal(head.headers.get('content-length'), '10');

        assert.equal((await call('DELETE', '/backup.zip')).status, 404);
        assert.equal((await call('DELETE', `/${SERVER_FILE}`)).status, 200);
        assert.equal(objects.has(SERVER_FILE), false);
        assert.ok(objects.has('backup.zip'));
        assert.deepEqual(fs.readdirSync(dir), [CLIENT_FILE]);

        // An unreachable bucket isn't an empty one.
        state.down = true;
        assert.equal((await call('GET', '')).status, 503);
    });
});
