// SPDX-License-Identifier: AGPL-3.0-only
import { HttpError } from '../errors.ts';
import { bearerToken, safeEqual } from '../util.ts';
import type { RequestHandler } from 'express';

// The admin API is for other servers, not for people in a meeting: they send ADMIN_API_KEY
// (Authorization: Bearer <key>), which may act on every meeting.
// `wrongKeyLimiter` slows down guessing; it only counts wrong keys, so someone guessing can't use up the limit of the
// server that has the right one.
export function createRequireAdminKey({
    apiKey,
    wrongKeyLimiter,
}: {
    apiKey: string;
    wrongKeyLimiter: RequestHandler;
}): RequestHandler {
    return function requireAdminKey(req, res, next) {
        const key = bearerToken(req);
        if (apiKey && key && safeEqual(key, apiKey)) return next();
        const refused = new HttpError(401, key ? 'invalidToken' : 'missingToken');
        return wrongKeyLimiter(req, res, (err?: unknown) => next(err ?? refused));
    };
}
