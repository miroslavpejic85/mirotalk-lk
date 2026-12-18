// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CAPTIONS_STOP_TOPIC } from '../shared/constants.ts';
import { captionsConfig, config, fakeDispatchClient, fakeRoomService, roomOf, withApp } from './helpers.ts';

test('captions endpoints are disabled unless configured', async () => {
    const svc = fakeRoomService();
    await withApp(config, { roomService: svc }, async (post) => {
        const host = await (await post('/api/token', { name: 'Host', room: 'no-cc' })).json();
        svc.connect(host);
        assert.equal(host.captions, false);
        const res = await post('/api/host/captions/start', {}, host.token);
        assert.equal(res.status, 503);
        assert.match((await res.json()).error, /not enabled/);
    });
});

test('moderators turn captions on and off by dispatching the captions agent', async () => {
    const svc = fakeRoomService();
    const dispatch = fakeDispatchClient(svc);
    await withApp(captionsConfig(), { roomService: svc, dispatchClient: dispatch }, async (post) => {
        const host = await (await post('/api/token', { name: 'Host', room: 'cc-room' })).json();
        svc.connect(host);
        const guest = await (await post('/api/token', { name: 'Guest', room: 'cc-room' })).json();
        svc.connect(guest);
        assert.equal(host.captions, true);

        assert.equal((await post('/api/host/captions/start', {}, guest.token)).status, 403);
        assert.equal((await post('/api/host/captions/stop', {}, host.token)).status, 409);

        const start = await post('/api/host/captions/start', {}, host.token);
        assert.equal(start.status, 200);
        assert.deepEqual(await start.json(), { ok: true, active: true });
        assert.deepEqual(
            dispatch.dispatches.map((d) => [d.room, d.agentName]),
            [['cc-room', 'mirotalk-lk-captions']],
        );
        assert.equal((await post('/api/host/captions/start', {}, host.token)).status, 409);

        // The agent has no name, so it doesn't take part in the unique-name check.
        assert.equal((await post('/api/token', { name: 'Another guest', room: 'cc-room' })).status, 200);

        const stop = await post('/api/host/captions/stop', {}, host.token);
        assert.equal(stop.status, 200);
        assert.deepEqual(await stop.json(), { ok: true, active: false });
        // This agent doesn't answer the request to stop (e.g. an older version), so it's removed.
        assert.deepEqual(dispatch.dispatches, []);
        assert.ok(
            svc.calls.some(
                ([type, room, identity]) => type === 'kick' && room === 'cc-room' && identity === 'agent-AD_0',
            ),
        );
        assert.equal((await post('/api/host/captions/stop', {}, host.token)).status, 409);
    });
});

test('a dispatch no worker took is dispatched again', async () => {
    const svc = fakeRoomService();
    const dispatch = fakeDispatchClient(svc, { lost: 1 });
    await withApp(captionsConfig(), { roomService: svc, dispatchClient: dispatch }, async (post) => {
        const host = await (await post('/api/token', { name: 'Host', room: 'cc-lost' })).json();
        svc.connect(host);
        assert.equal((await post('/api/host/captions/start', {}, host.token)).status, 200);
        assert.equal(dispatch.created, 2);
        // Only the dispatch that was taken is left.
        assert.deepEqual(
            dispatch.dispatches.map((d) => d.id),
            ['AD_1'],
        );
    });
});

test('captions report an unavailable agent and clean up the dispatch', async () => {
    const svc = fakeRoomService();
    const dispatch = fakeDispatchClient(svc, { joins: false });
    await withApp(captionsConfig(), { roomService: svc, dispatchClient: dispatch }, async (post) => {
        const host = await (await post('/api/token', { name: 'Host', room: 'cc-down' })).json();
        svc.connect(host);
        const res = await post('/api/host/captions/start', {}, host.token);
        assert.equal(res.status, 503);
        assert.match((await res.json()).error, /captions service is unavailable/);
        assert.deepEqual(dispatch.dispatches, []);
    });
});

test('turning captions off asks the agent to stop: it leaves on its own once its summary is posted', async () => {
    const svc = fakeRoomService();
    const dispatch = fakeDispatchClient(svc);
    // The agent clears its captions attribute when the server asks it to stop, and stays to post the summary.
    const sendData = svc.sendData.bind(svc);
    svc.sendData = async (room, data, kind, opts) => {
        await sendData(room, data, kind, opts);
        if (opts.topic !== CAPTIONS_STOP_TOPIC) return;
        for (const identity of opts.destinationIdentities ?? []) {
            const agent = roomOf(svc, room).participants.get(identity);
            if (agent) agent.attributes = { summary: 'writing' };
        }
    };
    await withApp(captionsConfig(), { roomService: svc, dispatchClient: dispatch }, async (post) => {
        const host = await (await post('/api/token', { name: 'Host', room: 'cc-summary' })).json();
        svc.connect(host);
        assert.equal((await post('/api/host/captions/start', {}, host.token)).status, 200);

        const stop = await post('/api/host/captions/stop', {}, host.token);
        assert.deepEqual(await stop.json(), { ok: true, active: false });
        assert.ok(
            svc.calls.some(
                ([type, room, identity]) => type === 'data' && room === 'cc-summary' && identity === 'agent-AD_0',
            ),
        );
        assert.ok(!svc.calls.some(([type]) => type === 'kick'));
        // Deleting its dispatch would end the agent's job before it posts the summary.
        assert.deepEqual(
            dispatch.dispatches.map((d) => d.id),
            ['AD_0'],
        );
        assert.equal((await post('/api/host/captions/stop', {}, host.token)).status, 409);

        // Captions turned on again while it's still writing: a new agent, and the first one is left alone.
        assert.equal((await post('/api/host/captions/start', {}, host.token)).status, 200);
        assert.deepEqual(
            dispatch.dispatches.map((d) => d.id),
            ['AD_0', 'AD_1'],
        );

        // Once it left, its dispatch is cleaned up.
        roomOf(svc, 'cc-summary').participants.delete('agent-AD_0');
        await post('/api/host/captions/stop', {}, host.token);
        roomOf(svc, 'cc-summary').participants.delete('agent-AD_1');
        assert.equal((await post('/api/host/captions/stop', {}, host.token)).status, 409);
        assert.deepEqual(dispatch.dispatches, []);
    });
});

test('the agent is told whether the app wants the transcript.ready webhook', async () => {
    const cases: [urls: string[], events: string[], wanted: boolean][] = [
        [['https://example.com/hook'], ['room.ended', 'transcript.ready'], true],
        [['https://example.com/hook'], ['room.ended'], false],
        [[], ['transcript.ready'], false],
    ];
    for (const [urls, events, wanted] of cases) {
        const svc = fakeRoomService();
        const dispatch = fakeDispatchClient(svc);
        await withApp(
            { ...captionsConfig(), webhooks: { urls, secret: '', events } },
            { roomService: svc, dispatchClient: dispatch },
            async (post) => {
                const host = await (await post('/api/token', { name: 'Host', room: 'cc-meta' })).json();
                svc.connect(host);
                assert.equal((await post('/api/host/captions/start', {}, host.token)).status, 200);
                assert.deepEqual(JSON.parse(dispatch.dispatches[0]?.metadata ?? ''), { transcriptWebhook: wanted });
            },
        );
    }
});
