// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TrackSource } from 'livekit-server-sdk';
import {
    at,
    authConfig,
    config,
    fakeEgressClient,
    fakeRoomService,
    recordingConfig,
    roomMeta,
    roomOf,
    withApp,
} from './helpers.ts';
import type { FakeRoomService } from './helpers.ts';
import type { Config } from '../src/config/load.ts';

const KEY = 'admin-key-0123456789-0123456789-0123';
const withKey = (base: Config = config): Config => ({ ...base, admin: { apiKey: KEY } });

const callerFor =
    (base: string) =>
    async (
        method: string,
        path: string,
        { key = KEY, body }: { key?: string; body?: unknown } = {},
    ): Promise<{ status: number; json: Record<string, unknown> }> => {
        const headers = { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) };
        const res = await fetch(`${base}/api/admin${path}`, { method, headers, body: JSON.stringify(body) });
        return { status: res.status, json: await res.json() };
    };

type Post = (path: string, body?: unknown, token?: string) => Promise<Response>;

// Starts `room` with a host and returns their /api/token response.
async function startMeeting(post: Post, svc: FakeRoomService, room: string, options = {}) {
    const host = await (await post('/api/token', { name: 'Teacher', room, ...options })).json();
    svc.connect(host);
    return host;
}

test('the admin API is off without ADMIN_API_KEY, and refuses any other token', async () => {
    const roomService = fakeRoomService();
    await withApp(config, { roomService }, async (_post, { base }) => {
        assert.equal((await callerFor(base)('GET', '/meetings')).status, 404);
    });
    await withApp(withKey(), { roomService }, async (post, { base }) => {
        const call = callerFor(base);
        const host = await startMeeting(post, roomService, 'class');
        for (const key of ['', 'wrong', `${KEY}x`, host.token]) {
            assert.equal((await call('GET', '/meetings', { key })).status, 401);
            assert.equal((await call('DELETE', '/meetings/class', { key })).status, 401);
        }
        assert.ok(roomService.rooms.has('class'));
    });
});

test('lists running meetings and who is in them, without their secrets', async () => {
    const roomService = fakeRoomService();
    await withApp(withKey(), { roomService }, async (post, { base }) => {
        const call = callerFor(base);
        const host = await startMeeting(post, roomService, 'class', { password: 'secret-pw' });
        roomService.join('class', 'student-1', [{ sid: 'TR_1', source: TrackSource.CAMERA }], { attendee: '1' }, 'Sam');
        // A role that the meeting doesn't list isn't one.
        roomService.join('class', 'old-host', [], { role: 'host' }, 'Old');
        roomOf(roomService, 'class').participants.set('captions', { identity: 'captions', kind: 4, attributes: {} });
        await roomService.createRoom({ name: 'netcheck.abc', metadata: '' });

        const list = await call('GET', '/meetings');
        assert.equal(list.status, 200);
        assert.equal(at(list.json, 'meetings', 'length'), 1);
        assert.equal(at(list.json, 'meetings', 0, 'name'), 'class');
        assert.equal(at(list.json, 'meetings', 0, 'locked'), true);

        const { status, json } = await call('GET', '/meetings/class');
        assert.equal(status, 200);
        assert.equal(at(json, 'meeting', 'participants'), 3);
        assert.ok(Date.parse(String(at(json, 'meeting', 'startedAt'))));
        assert.equal(json.recording, null);
        const off = { joinedAt: null, microphone: false, camera: false, screenShare: false };
        assert.deepEqual(json.participants, [
            { identity: host.identity, name: 'Teacher', role: 'host', attendee: false, ...off },
            { identity: 'student-1', name: 'Sam', role: null, attendee: true, ...off, camera: true },
            { identity: 'old-host', name: 'Old', role: null, attendee: false, ...off },
        ]);
        const { host: hostKeyHash, pw } = JSON.parse(roomOf(roomService, 'class').metadata ?? '{}');
        for (const secret of [hostKeyHash, pw]) {
            assert.ok(secret);
            assert.ok(!JSON.stringify([list.json, json]).includes(secret));
        }

        assert.equal((await call('GET', '/meetings/nobody-here')).status, 404);
        assert.equal((await call('GET', '/meetings/netcheck.abc')).status, 400);
    });
});

test('a join link decides who is host: guests never are, even when they come first', async () => {
    const roomService = fakeRoomService();
    await withApp(withKey(), { roomService }, async (post, { base }) => {
        const link = async (role: string, body = {}) =>
            (await callerFor(base)('POST', '/meetings/class/links', { body: { role, ...body } })).json;
        const join = async (name: string, ticket: unknown, extra = {}) => {
            const res = await post('/api/token', { name, room: 'class', ticket, ...extra });
            const json = await res.json();
            if (res.ok && json.token) roomService.connect(json);
            return { status: res.status, json };
        };
        const guest = await link('guest', { name: 'Sam & Co' });
        const host = await link('host', { expiresIn: 3600 });
        const url = new URL(String(guest.url));
        assert.equal(url.origin, base);
        assert.deepEqual(Object.fromEntries(url.searchParams), { room: 'class', name: 'Sam & Co' });
        assert.equal(url.hash, `#ticket=${String(guest.ticket)}`);
        const lifetime = Date.parse(String(host.expiresAt)) - Date.now();
        assert.ok(lifetime > 3_590_000 && lifetime <= 3_600_000);

        const early = await join('Student', guest.ticket);
        assert.equal(early.status, 403);
        assert.equal(early.json.code, 'MEETING_NOT_STARTED');
        assert.equal(roomService.rooms.has('class'), false);

        const teacher = await join('Teacher', host.ticket);
        assert.equal(teacher.json.isHost, true);
        assert.equal((await join('Student', guest.ticket)).json.isHost, false);
        // The host key of the browser they use doesn't make a guest host either.
        assert.equal((await join('Student 2', guest.ticket, { hostKey: teacher.json.hostKey })).json.isHost, false);

        // A second host joins the running meeting, locked or not, and can really act as host.
        await post('/api/host/lock', { password: 'secret-pw' }, teacher.json.token);
        await post('/api/host/close', { enabled: true }, teacher.json.token);
        assert.equal((await join('Student 3', guest.ticket)).json.code, 'ROOM_CLOSED');
        const second = await join('Assistant', host.ticket);
        assert.equal(second.json.isHost, true);
        assert.equal((await post('/api/host/close', { enabled: false }, second.json.token)).status, 200);
        assert.equal((await post('/api/host/close', { enabled: false }, teacher.json.token)).status, 200);
        assert.equal((await join('Student 3', guest.ticket)).json.code, 'PASSWORD_REQUIRED');
        assert.equal((await join('Student 3', guest.ticket, { password: 'secret-pw' })).status, 200);
    });
});

test('once a room has join links, leaving out the ticket does not make anyone host', async (t) => {
    const start = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const roomService = fakeRoomService();
    await withApp(withKey(), { roomService }, async (post, { base }) => {
        const link = async (role: string, expiresIn: number) =>
            (await callerFor(base)('POST', '/meetings/class/links', { body: { role, expiresIn } })).json.ticket;
        const join = async (name: string, room: string, extra = {}) => {
            const res = await post('/api/token', { name, room, ...extra });
            const json = await res.json();
            if (res.ok) roomService.connect(json);
            return json;
        };
        await link('guest', 7200);
        // A shorter link doesn't end the protection sooner.
        const ticket = await link('host', 60);
        assert.equal((await join('Sam', 'class')).code, 'MEETING_NOT_STARTED');
        assert.equal((await join('Ann', 'another-room')).isHost, true);

        assert.equal((await join('Teacher', 'class', { ticket })).isHost, true);
        assert.equal((await join('Sam', 'class')).isHost, false);

        // Everyone left: still not free to take.
        await roomService.deleteRoom('class');
        t.mock.timers.setTime(start + 7190_000);
        assert.equal((await join('Sam', 'class')).code, 'MEETING_NOT_STARTED');
        t.mock.timers.setTime(start + 7201_000);
        assert.equal((await join('Sam', 'class')).isHost, true);
    });
});

test('wrong keys are limited without using up the limit of the right one', async () => {
    const cfg = { ...withKey(), rateLimit: { windowMs: 60_000, max: 2 } };
    await withApp(cfg, { roomService: fakeRoomService() }, async (_post, { base }) => {
        const call = callerFor(base);
        const wrong = [];
        for (let i = 0; i < 4; i++) wrong.push((await call('GET', '/meetings', { key: 'wrong' })).status);
        assert.deepEqual(wrong, [401, 401, 429, 429]);
        assert.equal((await call('GET', '/meetings')).status, 200);
    });
});

test('a host link starts meetings without host sign-in; bad tickets are refused, not ignored', async (t) => {
    const roomService = fakeRoomService();
    let ticket = '';
    await withApp(withKey(authConfig()), { roomService }, async (post, { base }) => {
        const call = callerFor(base);
        const issued = await call('POST', '/meetings/class/links', { body: { role: 'host' } });
        ticket = String(issued.json.ticket);
        const status = async (room: string, value: string) =>
            (await post('/api/token', { name: 'Teacher', room, ticket: value })).status;
        assert.equal((await post('/api/token', { name: 'Teacher', room: 'class' })).status, 403);
        assert.equal(await status('class', ticket), 200);
        assert.equal(await status('other-class', ticket), 403);
        assert.equal(await status('class', `${ticket}x`), 403);
        assert.equal(await status('class', 'nonsense'), 403);
        for (const body of [
            {},
            { role: 'cohost' },
            { role: 'host', expiresIn: 5 },
            { role: 'host', expiresIn: '60' },
        ]) {
            assert.equal((await call('POST', '/meetings/class/links', { body })).status, 400);
        }
        t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 25 * 3600_000 });
        assert.equal(await status('class', ticket), 403);
        t.mock.timers.reset();
    });
    // The admin API was turned off: its links stop working, and don't fall back to joining without a role.
    await withApp(config, { roomService: fakeRoomService() }, async (post) => {
        assert.equal((await post('/api/token', { name: 'Teacher', room: 'class', ticket })).status, 403);
    });
});

test('changes the settings of a running meeting', async () => {
    const roomService = fakeRoomService();
    await withApp(withKey(), { roomService }, async (post, { base }) => {
        const call = callerFor(base);
        const change = (body: unknown, room = 'class') => call('PATCH', `/meetings/${room}`, { body });
        await startMeeting(post, roomService, 'class');
        const on = { password: 'secret-pw', closed: true, waitingRoom: true, webinar: true };
        const { status, json } = await change({ ...on, moderation: { chatOff: true } });
        assert.equal(status, 200);
        for (const field of ['locked', 'closed', 'waitingRoom', 'webinar'])
            assert.equal(at(json, 'meeting', field), true);
        assert.equal(at(json, 'meeting', 'moderation', 'chatOff'), true);
        assert.equal(at(json, 'meeting', 'moderation', 'joinMuted'), false);

        // Only what's asked changes.
        const cleared = (await change({ password: '', closed: false })).json;
        assert.equal(at(cleared, 'meeting', 'locked'), false);
        assert.equal(at(cleared, 'meeting', 'waitingRoom'), true);

        // One bad value: nothing changes.
        const before = roomMeta(roomService, 'class');
        for (const bad of [{}, { name: 'x' }, { closed: true, webinar: 'yes' }, { closed: true, password: 'abc' }]) {
            assert.equal((await change(bad)).status, 400);
        }
        assert.deepEqual(roomMeta(roomService, 'class'), before);
        assert.equal((await change({ closed: true }, 'nobody-here')).status, 404);
    });
});

test('mutes and removes people, the host included, and ends the meeting', async () => {
    const roomService = fakeRoomService();
    await withApp(withKey(), { roomService }, async (post, { base }) => {
        const call = callerFor(base);
        const host = await startMeeting(post, roomService, 'class');
        roomService.join('class', 'student 1', [
            { sid: 'TR_M', source: TrackSource.MICROPHONE },
            { sid: 'TR_C', source: TrackSource.CAMERA },
        ]);
        roomService.calls.length = 0;
        const student = `/meetings/class/participants/${encodeURIComponent('student 1')}`;
        assert.deepEqual((await call('POST', `${student}/mute`)).json, { ok: true, muted: 1 });
        assert.deepEqual((await call('POST', `${student}/camera-off`)).json, { ok: true, stopped: 1 });
        assert.deepEqual(
            roomService.calls.filter(([type]) => type === 'mute').map((c) => c[3]),
            ['TR_M', 'TR_C'],
        );
        assert.equal((await call('DELETE', student)).status, 200);
        assert.equal((await call('DELETE', student)).status, 404);
        assert.equal((await call('DELETE', `/meetings/class/participants/${host.identity}`)).status, 200);
        assert.equal(roomOf(roomService, 'class').participants.size, 0);

        assert.deepEqual(await call('DELETE', '/meetings/class'), { status: 200, json: { ok: true } });
        assert.equal(roomService.rooms.has('class'), false);
        assert.equal((await call('DELETE', '/meetings/class')).status, 404);
    });
});

test('starts and stops server recordings, and everyone in the meeting is told', async () => {
    const roomService = fakeRoomService();
    const egressClient = fakeEgressClient();
    await withApp(withKey(recordingConfig()), { roomService, egressClient }, async (post, { base }) => {
        const call = callerFor(base);
        await startMeeting(post, roomService, 'class');
        await startMeeting(post, roomService, 'private', { e2ee: true });

        const started = await call('POST', '/meetings/class/recording/start');
        assert.deepEqual(started, { status: 200, json: { ok: true, egressId: 'EG_0', active: true } });
        assert.ok(
            roomService.calls.some((c) => c[0] === 'data' && c[2] === '*' && String(c[3]).includes('"active":true')),
        );
        const { recording } = (await call('GET', '/meetings/class')).json;
        assert.equal(at(recording, 'id'), 'EG_0');
        assert.equal(at(recording, 'method'), 'server');
        assert.equal((await call('POST', '/meetings/class/recording/start')).status, 409);

        const stopped = await call('POST', '/meetings/class/recording/stop');
        assert.equal(at(stopped.json, 'files', 'length'), 1);
        assert.equal((await call('GET', '/meetings/class')).json.recording, null);

        assert.equal((await call('POST', '/meetings/private/recording/start')).status, 409);
        assert.equal((await call('POST', '/meetings/nobody-here/recording/start')).status, 404);
        assert.equal(egressClient.egresses.length, 1);
    });
    await withApp(withKey(), { roomService }, async (_post, { base }) => {
        assert.equal((await callerFor(base)('POST', '/meetings/class/recording/start')).status, 503);
    });
});
