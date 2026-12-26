// SPDX-License-Identifier: AGPL-3.0-only
import { pipeline } from 'node:stream/promises';
import { Router } from 'express';
import { HttpError } from '../errors.ts';
import { fieldOf, noStore } from '../util.ts';
import { parseDownloadTime, parseRecordingQuery } from '../validation.ts';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { RecordingFiles } from '../services/recording-files.ts';

// /api/admin/recordings: saved recordings, for other servers with ADMIN_API_KEY (services/recording-files.ts).
// routes/index.ts checks the key.
export function createAdminRecordingsRouter({
    recordings,
    publicOrigin,
}: {
    recordings: RecordingFiles;
    // The app's address for the people who open a download link.
    publicOrigin: (req: Request) => string;
}) {
    const router = Router();

    // `?room=&limit=&offset=`, all optional.
    router.get('/recordings', async (req, res) => {
        res.json(await recordings.list(parseRecordingQuery(req.query)));
    });

    // `?expiresIn=` (seconds): how long `downloadUrl` works.
    router.get('/recordings/:file', async (req, res) => {
        const expiresIn = parseDownloadTime(req.query);
        const recording = await recordings.get(req.params.file);
        const token = recordings.downloadToken(recording.file, expiresIn);
        res.json({
            recording,
            downloadUrl: `${publicOrigin(req)}/api/downloads/${recording.file}?token=${token}`,
            expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
        });
    });

    router.delete('/recordings/:file', async (req, res) => {
        await recordings.remove(req.params.file);
        res.json({ ok: true });
    });

    return router;
}

// What to do when a file on disk couldn't be sent: answer, unless the answer had already begun or nobody waits for it.
const sendFailed =
    (res: Response, next: NextFunction) =>
    (err: unknown): void => {
        if (!err || res.headersSent || fieldOf(err, 'code') === 'ECONNABORTED') return;
        res.removeHeader('Content-Type');
        res.removeHeader('Content-Disposition');
        const status = fieldOf(err, 'status');
        if (status === 416) next(new HttpError(416, 'invalidRequest'));
        else if (status === 404) next(new HttpError(404, 'notFound'));
        else next(err);
    };

// GET /api/downloads/:file?token=...: a recording, for whoever has the link from the admin API. Parts of it can be
// asked for (Range), so a player can seek and a download can be resumed.
export function createDownloadsRouter({
    recordings,
    limiter,
}: {
    recordings: Pick<RecordingFiles, 'download'>;
    limiter: RequestHandler;
}) {
    const router = Router();

    router.get('/:file', limiter, noStore, async (req: Request<{ file: string }>, res, next) => {
        const { file } = req.params;
        const token = typeof req.query.token === 'string' ? req.query.token : '';
        const content = await recordings.download(file, token, req.get('range'));
        res.attachment(file);
        // The link is the permission: another site may show the recording in its own player.
        res.set('Cross-Origin-Resource-Policy', 'cross-origin');
        if ('path' in content) {
            res.sendFile(content.path, { dotfiles: 'allow', cacheControl: false }, sendFailed(res, next));
            return;
        }
        res.status(content.status).set(content.headers);
        if (req.method === 'HEAD') {
            content.stream.destroy();
            res.end();
            return;
        }
        // Once the headers are out, all that's left for a failure (or someone closing the page) is to hang up.
        await pipeline(content.stream, res).catch(() => res.destroy());
    });

    return router;
}
