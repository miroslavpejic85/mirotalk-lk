// SPDX-License-Identifier: AGPL-3.0-only
// The admin API's page (docs.html), in the browser: Swagger UI for admin.json.
// oxlint-disable-next-line typescript/no-unsafe-call -- a plain script's global, without types
globalThis.SwaggerUIBundle({
    url: '/api/admin/openapi.json',
    dom_id: '#swagger-ui',
    deepLinking: true,
    displayRequestDuration: true,
    tryItOutEnabled: true,
    // The key is forgotten when the page closes: it controls every meeting.
    persistAuthorization: false,
    // No badge from swagger.io: nothing here is sent to another site.
    validatorUrl: null,
});
