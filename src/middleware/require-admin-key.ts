// SPDX-License-Identifier: AGPL-3.0-only
import { HttpError } from '../errors.ts';
import { bearerToken, safeEqual } from '../util.ts';
import type { RequestHandler } from 'express';

// The admin API is for other servers, not for people in a meeting: they send ADMIN_API_KEY
// (Authorization: Bearer <key>), which may act on every meeting.
export function createRequireAdminKey({ apiKey }: { apiKey: string }): RequestHandler {
    return function requireAdminKey(req, _res, next) {
        const key = bearerToken(req);
        if (!key) throw new HttpError(401, 'missingToken');
        if (!apiKey || !safeEqual(key, apiKey)) throw new HttpError(401, 'invalidToken');
        next();
    };
}
