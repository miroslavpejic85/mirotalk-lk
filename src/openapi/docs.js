// SPDX-License-Identifier: AGPL-3.0-only
// The admin API's page (docs.html), in the browser: Scalar (scalar/, see docs/development.md) for admin.json.
// oxlint-disable-next-line typescript/no-unsafe-call, typescript/no-unsafe-member-access -- a plain script's global
globalThis.Scalar.createApiReference('#api', {
    url: '/api/admin/openapi.json',
    defaultHttpClient: { targetKey: 'shell', clientKey: 'curl' },
    // The app's own link colours (public/css/base.css).
    customCss: `
        .light-mode { --scalar-color-accent: #0266c4; }
        .dark-mode { --scalar-color-accent: #1fd5f9; }
    `,
    // The key is forgotten when the page closes: it controls every meeting.
    persistAuth: false,
    // Nothing here is sent to another site: no fonts, statistics, AI chat or hosted client from scalar.com.
    withDefaultFonts: false,
    telemetry: false,
    agent: { disabled: true },
    mcp: { disabled: true },
    hideClientButton: true,
    showDeveloperTools: 'never',
});
