// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { errorHandler } from '../src/errors.ts';
import { configureLogger, createLogger, requestLogger } from '../src/logger.ts';

const originalLog = console.log;
const originalError = console.error;

function capture() {
    const lines: [string, string][] = [];
    console.log = (line: string) => lines.push(['out', line]);
    console.error = (line: string) => lines.push(['err', line]);
    return lines;
}

afterEach(() => {
    console.log = originalLog;
    console.error = originalError;
    configureLogger({ level: 'silent' });
});

test('logger writes JSON lines with level, scope and fields', () => {
    configureLogger({ level: 'info', format: 'json' });
    const lines = capture();
    const log = createLogger('test');
    log.debug('hidden');
    log.info('hello', { room: 'demo' });
    log.error('boom', { error: new Error('bad') });

    assert.equal(lines.length, 2);
    const [stream, line] = lines[0];
    assert.equal(stream, 'out');
    const info = JSON.parse(line);
    assert.equal(info.level, 'info');
    assert.equal(info.scope, 'test');
    assert.equal(info.msg, 'hello');
    assert.equal(info.room, 'demo');
    assert.ok(info.time);

    assert.equal(lines[1][0], 'err');
    const error = JSON.parse(lines[1][1]);
    assert.equal(error.error.message, 'bad');
    assert.match(error.error.stack, /Error: bad/);
});

test('logger pretty format and silent level', () => {
    configureLogger({ level: 'warn', format: 'pretty' });
    const lines = capture();
    const log = createLogger('http');
    log.info('skipped');
    log.warn('GET /api/x', { status: 404, ms: 3 });
    assert.deepEqual(lines, [['err', 'WARN  [http] GET /api/x status=404 ms=3']]);

    configureLogger({ level: 'silent' });
    log.error('nothing');
    assert.equal(lines.length, 1);
});

test('the request log leaves out the tokens of download links, and keeps other queries', async (t) => {
    const app = express();
    app.use(requestLogger());
    app.use((_req, res) => res.end());
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    await new Promise((resolve) => server.once('listening', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    configureLogger({ level: 'info', format: 'json' });
    const lines = capture();
    for (const url of [
        '/api/downloads/math.mp4?token=secret',
        '/API/Downloads/math.mp4?token=secret',
        '/api/admin/recordings?room=math',
    ]) {
        await (await fetch(`http://127.0.0.1:${address.port}${url}`)).text();
    }
    assert.deepEqual(
        lines.map(([, line]) => JSON.parse(line).msg),
        ['GET /api/downloads/math.mp4?…', 'GET /API/Downloads/math.mp4?…', 'GET /api/admin/recordings?room=math'],
    );
});

test('an unexpected error is logged without the token of a download link', () => {
    configureLogger({ level: 'error', format: 'json' });
    const lines = capture();
    const app = express();
    const failing: express.RequestHandler = () => {
        throw new Error('disk failed');
    };
    app.get('/api/downloads/:file', failing);
    app.use(errorHandler);
    return new Promise<void>((resolve, reject) => {
        const server = app.listen(0, '127.0.0.1', () => {
            const address = server.address();
            assert(address && typeof address !== 'string');
            fetch(`http://127.0.0.1:${address.port}/api/downloads/math.mp4?token=secret`)
                .then((res) => {
                    assert.equal(res.status, 500);
                    assert.equal(lines.length, 1);
                    assert.equal(JSON.parse(lines[0][1]).path, '/api/downloads/math.mp4?…');
                })
                .then(resolve, reject)
                .finally(() => server.close());
        });
    });
});
