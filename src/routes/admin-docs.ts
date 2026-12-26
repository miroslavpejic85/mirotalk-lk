// SPDX-License-Identifier: AGPL-3.0-only
import { createRequire } from 'node:module';
import path from 'node:path';
import { Router } from 'express';
import type { RequestHandler } from 'express';

const require = createRequire(import.meta.url);

// What the admin API can do: /api/admin/openapi.json (OpenAPI) for Postman or code generators, and /api/admin/docs, a
// page to read it and try requests with the key. Neither needs the key to open: they hold nothing secret.
export function createAdminDocsRouter({ rootDir, limiter }: { rootDir: string; limiter: RequestHandler }) {
    const router = Router();
    const dir = path.join(rootDir, 'src/openapi');
    const swaggerUi = path.dirname(require.resolve('swagger-ui-dist/package.json'));
    const send =
        (root: string, file: string): RequestHandler =>
        (_req, res) => {
            res.set('Cache-Control', 'no-cache');
            res.sendFile(file, { root, cacheControl: false });
        };

    // Such tools load the file by its address, from any site.
    const anySite: RequestHandler = (_req, res, next) => {
        res.set('Access-Control-Allow-Origin', '*');
        next();
    };
    router.get('/openapi.json', limiter, anySite, send(dir, 'admin.json'));
    router.get('/docs', limiter, send(dir, 'docs.html'));
    router.get('/docs/docs.js', limiter, send(dir, 'docs.js'));
    for (const file of ['swagger-ui.css', 'swagger-ui-bundle.js']) {
        router.get(`/docs/${file}`, limiter, send(swaggerUi, file));
    }
    return router;
}
