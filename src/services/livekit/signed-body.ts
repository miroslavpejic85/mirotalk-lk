// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import type { TokenVerifier } from './sdk.ts';

// Checks a request signed like LiveKit's webhooks: the Authorization header is a token signed with the LiveKit
// API key whose `sha256` claim is the body's hash. The captions agent (agent/main.py) signs its reports this way.
export async function verifySignedBody(
    verifier: Pick<TokenVerifier, 'verify'>,
    body: string,
    authorization: string | undefined,
): Promise<void> {
    if (!authorization) throw new Error('authorization header is empty');
    const claims = await verifier.verify(authorization.replace(/^Bearer\s+/i, ''));
    if (!claims.sha256 || claims.sha256 !== createHash('sha256').update(body).digest('base64')) {
        throw new Error('sha256 checksum of body does not match');
    }
}
