// SPDX-License-Identifier: AGPL-3.0-only
// The admin API's OpenAPI file (src/openapi/admin.json) describes what the server really does: the same routes, and
// answers of the documented shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Router } from 'express';
import { MODERATION_KEYS } from '../shared/room-meta.ts';
import { createServices } from '../src/container.ts';
import { createAdminRecordingsRouter } from '../src/routes/admin-recordings.ts';
import { createAdminRouter } from '../src/routes/admin.ts';
import { at, fakeEgressClient, fakeRoomService, isRecord, recordingConfig, rootDir, withApp } from './helpers.ts';
import type { Config } from '../src/config/load.ts';

const KEY = 'admin-key-0123456789-0123456789-0123';
const spec: unknown = JSON.parse(fs.readFileSync(path.join(rootDir, 'src/openapi/admin.json'), 'utf8'));
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

const fieldsOf = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

function resolve(schema: unknown): Record<string, unknown> {
    const ref = at(schema, '$ref');
    if (typeof ref !== 'string') return fieldsOf(schema);
    const target = at(spec, ...ref.replace('#/', '').split('/'));
    assert.ok(target, `${ref} exists`);
    return resolve(target);
}

// What's wrong with `value` for `schema`: the parts of JSON Schema the file uses. A field it doesn't mention is wrong
// too, so new ones can't be forgotten.
function problems(schema: unknown, value: unknown, where = 'body'): string[] {
    const { type, nullable, enum: allowed, required, properties, items } = resolve(schema);
    if (value === null) return nullable === true ? [] : [`${where} is null`];
    if (Array.isArray(allowed) && !allowed.includes(value)) return [`${where} is ${JSON.stringify(value)}`];
    if (type === 'array') {
        if (!Array.isArray(value)) return [`${where} isn't an array`];
        return value.flatMap((item, i) => problems(items, item, `${where}[${i}]`));
    }
    if (type === 'object') {
        if (!isRecord(value)) return [`${where} isn't an object`];
        const known = fieldsOf(properties);
        const missing = (Array.isArray(required) ? required : []).filter((key) => !(String(key) in value));
        return [
            ...missing.map((key) => `${where}.${String(key)} is missing`),
            ...Object.entries(value).flatMap(([key, field]) =>
                key in known ? problems(known[key], field, `${where}.${key}`) : [`${where}.${key} isn't documented`],
            ),
        ];
    }
    const actual = Number.isInteger(value) ? 'integer' : typeof value;
    return actual === type ? [] : [`${where} is a ${actual}, not a ${String(type)}`];
}

const adminConfig = (dir: string): Config => {
    const base = recordingConfig();
    return { ...base, admin: { apiKey: KEY }, clientRecording: { ...base.clientRecording, dir } };
};

test('the OpenAPI file lists exactly the routes of the admin API', () => {
    const services = createServices(adminConfig('/nowhere'), {
        roomService: fakeRoomService(),
        egressClient: fakeEgressClient(),
    });
    assert.ok(services.admin && services.recordingFiles);
    const publicOrigin = () => '';
    const routers: Router[] = [
        createAdminRouter({ admin: services.admin, serverRecording: true, publicOrigin }),
        createAdminRecordingsRouter({ recordings: services.recordingFiles, publicOrigin }),
    ];
    const served = routers.flatMap((router) =>
        router.stack.flatMap(({ route }) =>
            route ? route.stack.map((layer) => `${layer.method} ${String(route.path).replace(/:(\w+)/g, '{$1}')}`) : [],
        ),
    );
    const documented = Object.entries(fieldsOf(at(spec, 'paths'))).flatMap(([url, item]) =>
        Object.keys(fieldsOf(item))
            .filter((key) => METHODS.includes(key))
            .map((method) => `${method} ${url}`),
    );
    assert.deepEqual(documented.sort(), served.sort());
    for (const name of ['Moderation', 'MeetingChanges']) {
        const schema = at(spec, 'components', 'schemas', name);
        const settings = name === 'Moderation' ? schema : at(schema, 'properties', 'moderation');
        assert.deepEqual(Object.keys(fieldsOf(at(settings, 'properties'))), [...MODERATION_KEYS], name);
    }
});

test('the admin API answers as its OpenAPI file says, which anyone may load', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirotalk-openapi-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = 'class-2026-01-02T100000.mp4';
    fs.writeFileSync(path.join(dir, file), 'mp4');
    const roomService = fakeRoomService();
    const deps = { roomService, egressClient: fakeEgressClient() };
    await withApp(adminConfig(dir), deps, async (post, { base }) => {
        const served = await fetch(`${base}/api/admin/openapi.json`);
        assert.equal(served.status, 200);
        assert.equal(served.headers.get('access-control-allow-origin'), '*');
        assert.deepEqual(await served.json(), spec);
        for (const page of ['docs', 'docs/docs.js', 'docs/swagger-ui.css', 'docs/swagger-ui-bundle.js']) {
            assert.equal((await fetch(`${base}/api/admin/${page}`)).status, 200, page);
        }
        assert.equal((await fetch(`${base}/api/admin/docs/package.json`)).status, 401);

        const host = await (await post('/api/token', { name: 'Teacher', room: 'class' })).json();
        roomService.connect(host);
        roomService.join('class', 'sam', [], {}, 'Sam');

        const tested = new Set<string>();
        const check = async (method: string, url: string, status = 200) => {
            const values: Record<string, string> = { room: 'class', identity: 'sam', file };
            const target = url.replace(/\{(\w+)\}/g, (_, name: string) => values[name]);
            const operation = at(spec, 'paths', url, method);
            const body = at(operation, 'requestBody', 'content', 'application/json', 'example');
            const res = await fetch(`${base}/api/admin${target}`, {
                method: method.toUpperCase(),
                headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
                body: body ? JSON.stringify(body) : undefined,
            });
            const what = `${method} ${url} ${status}`;
            assert.equal(res.status, status, what);
            const response = at(operation, 'responses', String(status));
            assert.ok(response, `${what} is documented`);
            const schema = at(resolve(response), 'content', 'application/json', 'schema');
            assert.deepEqual(problems(schema, await res.json()), [], what);
            tested.add(`${method} ${url}`);
        };
        const room = '/meetings/{room}';
        await check('post', `${room}/links`);
        await check('get', '/meetings');
        await check('patch', room);
        await check('post', `${room}/recording/start`);
        await check('get', room);
        await check('post', `${room}/recording/start`, 409);
        await check('post', `${room}/recording/stop`);
        await check('post', `${room}/participants/{identity}/mute`);
        await check('post', `${room}/participants/{identity}/camera-off`);
        await check('delete', `${room}/participants/{identity}`);
        await check('delete', room);
        await check('get', room, 404);
        await check('get', '/recordings');
        await check('get', '/recordings/{file}');
        await check('delete', '/recordings/{file}');

        const all = Object.values(fieldsOf(at(spec, 'paths'))).flatMap((item) =>
            Object.keys(fieldsOf(item)).filter((key) => METHODS.includes(key)),
        );
        assert.equal(tested.size, all.length, 'every operation is tested');
    });
});
