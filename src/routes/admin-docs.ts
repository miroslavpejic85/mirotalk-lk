// SPDX-License-Identifier: AGPL-3.0-only
import path from 'node:path';
import { Router } from 'express';
import type { RequestHandler } from 'express';

// Scalar styles the page with inline <style> elements, which the app's own policy (middleware/security.ts) doesn't
// allow. In return this page may talk to this server only.
const PAGE_CSP = [
    "default-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
].join('; ');

// What the admin API can do: /api/admin/openapi.json (OpenAPI) for Postman or code generators, and /api/admin/docs, a
// page to read it and try requests with the key. Neither needs the key to open: they hold nothing secret.
export function createAdminDocsRouter({ rootDir, limiter }: { rootDir: string; limiter: RequestHandler }) {
    const router = Router();
    const root = path.join(rootDir, 'src/openapi');
    const send =
        (file: string): RequestHandler =>
        (_req, res) => {
            res.set('Cache-Control', 'no-cache');
            res.sendFile(file, { root, cacheControl: false });
        };

    // Such tools load the file by its address, from any site.
    const anySite: RequestHandler = (_req, res, next) => {
        res.set('Access-Control-Allow-Origin', '*');
        next();
    };
    const pagePolicy: RequestHandler = (_req, res, next) => {
        res.set('Content-Security-Policy', PAGE_CSP);
        next();
    };
    router.get('/openapi.json', limiter, anySite, send('admin.json'));
    router.get('/docs', limiter, pagePolicy, send('docs.html'));
    router.get('/docs/docs.js', limiter, send('docs.js'));
    router.get('/docs/scalar.js', limiter, send('scalar/standalone.js'));
    return router;
}
