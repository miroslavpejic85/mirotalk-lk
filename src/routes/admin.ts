// SPDX-License-Identifier: AGPL-3.0-only
import { Router } from 'express';
import { HttpError } from '../errors.ts';
import { requireFeature } from '../middleware/require-feature.ts';
import { noStore } from '../util.ts';
import { isValidRoom, parseIdentity, parseLinkRequest, parseMeetingChanges } from '../validation.ts';
import type { Request, RequestHandler } from 'express';
import type { Admin } from '../services/admin.ts';

// /api/admin/*: running meetings, for other servers with ADMIN_API_KEY (services/admin.ts). Only mounted when it's set.
export function createAdminRouter({
    admin,
    serverRecording = false,
    limiter,
    requireAdminKey,
    publicOrigin,
}: {
    admin: Admin;
    serverRecording?: boolean;
    limiter: RequestHandler;
    requireAdminKey: RequestHandler;
    // The app's address for the people who open a join link.
    publicOrigin: (req: Request) => string;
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

    // Body: the settings to change (see MeetingChanges).
    router.patch('/meetings/:room', async (req, res) => {
        res.json({ meeting: await admin.updateMeeting(req.params.room, parseMeetingChanges(req.body)) });
    });

    // Body `{ role: 'host' | 'guest', name?, expiresIn? }`. The ticket is in the link's fragment, so it doesn't end up
    // in server logs or Referer headers.
    router.post('/meetings/:room/links', (req, res) => {
        const { room } = req.params;
        const { role, name, expiresIn } = parseLinkRequest(req.body);
        const { ticket, expiresAt } = admin.joinTicket(room, role, expiresIn);
        const query = new URLSearchParams({ room, ...(name ? { name } : {}) });
        res.json({ role, url: `${publicOrigin(req)}/?${query.toString()}#ticket=${ticket}`, ticket, expiresAt });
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
