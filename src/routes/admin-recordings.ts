// SPDX-License-Identifier: AGPL-3.0-only
import { pipeline } from 'node:stream/promises';
import { Router } from 'express';
import { noStore } from '../util.ts';
import { parseDownloadTime, parseRecordingQuery } from '../validation.ts';
import type { Request, RequestHandler } from 'express';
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

    router.get('/:file', limiter, noStore, async (req: Request<{ file: string }>, res) => {
        const { file } = req.params;
        const token = typeof req.query.token === 'string' ? req.query.token : '';
        const content = await recordings.download(file, token, req.get('range'));
        res.attachment(file);
        // The link is the permission: another site may show the recording in its own player.
        res.set('Cross-Origin-Resource-Policy', 'cross-origin');
        if ('path' in content) {
            res.sendFile(content.path, { dotfiles: 'allow', cacheControl: false });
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
