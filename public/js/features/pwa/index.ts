// SPDX-License-Identifier: AGPL-3.0-only
// The installable app: registers the service worker. This is its public API: other modules import from here, never from
// its other files.
export { initPwa } from './pwa.ts';
