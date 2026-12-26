// SPDX-License-Identifier: AGPL-3.0-only
import { Router } from 'express';
import { HttpError } from '../errors.ts';
import { requireFeature } from '../middleware/require-feature.ts';
import { noStore } from '../util.ts';
import { isValidRoom, parseIdentity } from '../validation.ts';
import type { RequestHandler } from 'express';
import type { Admin } from '../services/admin.ts';

// /api/admin/*: running meetings, for other servers with ADMIN_API_KEY (services/admin.ts). Only mounted when it's set.
export function createAdminRouter({
    admin,
    serverRecording = false,
    limiter,
    requireAdminKey,
}: {
    admin: Admin;
    serverRecording?: boolean;
    limiter: RequestHandler;
    requireAdminKey: RequestHandler;
}) {
    const router = Router();

    router.use(limiter, noStore, requireAdminKey);
    router.param('room', (_req, _res, next, room) => {
        next(isValidRoom(room) ? undefined : new HttpError(400, 'invalidRoomName'));
    });

    router.get('/meetings', async (_req, res) => {
        res.json({ meetings: await admin.listMeetings() });
    });

    router.get('/meetings/:room', async (req, res) => {
        res.json(await admin.getMeeting(req.params.room));
    });

    router.delete('/meetings/:room', async (req, res) => {
        await admin.endMeeting(req.params.room);
        res.json({ ok: true });
    });

    router.delete('/meetings/:room/participants/:identity', async (req, res) => {
        await admin.removeParticipant(req.params.room, parseIdentity(req.params.identity));
        res.json({ ok: true });
    });

    router.post('/meetings/:room/participants/:identity/mute', async (req, res) => {
        const muted = await admin.muteParticipant(req.params.room, parseIdentity(req.params.identity));
        res.json({ ok: true, muted });
    });

    router.post('/meetings/:room/participants/:identity/camera-off', async (req, res) => {
        const stopped = await admin.turnOffCamera(req.params.room, parseIdentity(req.params.identity));
        res.json({ ok: true, stopped });
    });

    router.use('/meetings/:room/recording', requireFeature(serverRecording, 'recordingDisabled'));

    router.post('/meetings/:room/recording/start', async (req, res) => {
        res.json({ ok: true, ...(await admin.startRecording(req.params.room)) });
    });

    router.post('/meetings/:room/recording/stop', async (req, res) => {
        res.json({ ok: true, ...(await admin.stopRecording(req.params.room)) });
    });

    return router;
}
