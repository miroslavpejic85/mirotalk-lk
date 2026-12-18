// SPDX-License-Identifier: AGPL-3.0-only
import express from 'express';
import { HttpError } from '../errors.ts';
import { createLogger } from '../logger.ts';
import type { Logger } from '../logger.ts';
import { errorMessage } from '../util.ts';
import { parseTranscriptReport } from '../validation.ts';
import { verifySignedBody } from '../services/livekit/signed-body.ts';
import { transcriptEvent } from '../services/webhooks.ts';
import type { RequestHandler } from 'express';
import type { TokenVerifier, WebhookEvent, WebhookReceiver } from '../services/livekit/sdk.ts';
import type { Webhooks } from '../services/webhooks.ts';

// POST /api/webhooks/livekit – events from LiveKit (livekit.yaml `webhook:`), signed with the LiveKit API key.
// Answers right away; forwarding to WEBHOOK_URLS (and `onEvent(event)`, the app's own handling) happens in the
// background so LiveKit isn't held up.
// POST /api/webhooks/transcript – the captions agent's transcript and summary when captions end, signed the same
// way, forwarded as the transcript.ready webhook.
export function createWebhooksRouter({
    receiver,
    verifier,
    webhooks,
    limiter,
    onEvent = null,
    logger: log = createLogger('webhooks'),
}: {
    receiver: Pick<WebhookReceiver, 'receive'>;
    verifier: Pick<TokenVerifier, 'verify'>;
    webhooks: Pick<Webhooks, 'dispatch' | 'send'>;
    limiter: RequestHandler;
    onEvent?: ((event: WebhookEvent) => void) | null;
    logger?: Logger;
}) {
    const router = express.Router();
    const bodyOf = (req: express.Request): string => (Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '');

    router.post(
        '/livekit',
        limiter,
        // LiveKit sends `application/webhook+json`; the signature covers the exact bytes.
        express.raw({ type: () => true, limit: '64kb' }),
        async (req, res) => {
            const body = bodyOf(req);
            let event;
            try {
                event = await receiver.receive(body, req.get('Authorization'));
            } catch (err) {
                log.warn('Rejected LiveKit webhook', { error: errorMessage(err) });
                throw new HttpError(401, 'invalidWebhookSignature');
            }
            res.json({ ok: true });
            onEvent?.(event);
            webhooks.dispatch(event).catch((err: unknown) => log.error('Webhook dispatch failed', { error: err }));
        },
    );

    router.post('/transcript', limiter, express.raw({ type: () => true, limit: '2mb' }), async (req, res) => {
        const body = bodyOf(req);
        try {
            await verifySignedBody(verifier, body, req.get('Authorization'));
        } catch (err) {
            log.warn('Rejected transcript report', { error: errorMessage(err) });
            throw new HttpError(401, 'invalidWebhookSignature');
        }
        let input: unknown;
        try {
            input = JSON.parse(body);
        } catch {
            throw new HttpError(400, 'invalidRequest');
        }
        const { room, transcript } = parseTranscriptReport(input);
        res.json({ ok: true });
        webhooks
            .send(transcriptEvent(room, transcript))
            .catch((err: unknown) => log.error('Webhook dispatch failed', { error: err }));
    });

    return router;
}
