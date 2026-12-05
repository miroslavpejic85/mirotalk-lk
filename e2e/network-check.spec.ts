// SPDX-License-Identifier: AGPL-3.0-only
import { chromium, expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { OPEN_URL, closeContexts, joinRoom, openLobby, uniqueRoom } from './helpers.ts';

test.afterEach(closeContexts);

const step = (page: Page, name: string): Locator => page.locator(`#netcheck-steps [data-step="${name}"]`);

test('the lobby network check reaches the server, connects over UDP and measures the upload', async ({ browser }) => {
    const page = await openLobby(browser, OPEN_URL);
    await page.click('#netcheck-open');
    await expect(page.locator('#netcheck-dialog')).toBeVisible();
    await expect(page.locator('#netcheck-again')).toBeDisabled();

    await expect(page.locator('#netcheck-result')).toBeVisible({ timeout: 30_000 });
    await expect(step(page, 'server')).toHaveAttribute('data-status', 'ok');
    await expect(step(page, 'media')).toHaveAttribute('data-status', 'ok');
    await expect(step(page, 'media').locator('.netcheck-detail')).toHaveText('Direct connection (UDP)');
    await expect(step(page, 'turn').locator('.netcheck-detail')).toHaveText('Not needed');
    await expect(step(page, 'quality').locator('.netcheck-detail')).toContainText(/Upload [\d.]+ [kM]b\/s/);
    await expect(page.locator('#netcheck-hints li')).not.toContainText(['UDP is blocked']);
    await expect(page.locator('#netcheck-again')).toBeEnabled();

    // Closing the dialog stops a run; joining works as usual afterwards.
    await page.click('#netcheck-again');
    await expect(step(page, 'server')).toHaveAttribute('data-status', /running|ok/);
    await page.keyboard.press('Escape');
    await expect(page.locator('#netcheck-dialog')).toBeHidden();
    await joinRoom(page, { name: 'Checked', room: uniqueRoom('netcheck') });
});

test('the network check explains when UDP is blocked and media goes over TCP', async () => {
    // Chrome without UDP for WebRTC, like a network that blocks it: ICE falls back to LiveKit's TCP port.
    const browser = await chromium.launch({
        args: [
            '--use-fake-ui-for-media-stream',
            '--use-fake-device-for-media-stream',
            '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        ],
    });
    try {
        const page = await openLobby(browser, OPEN_URL);
        await page.click('#netcheck-open');
        await expect(page.locator('#netcheck-result')).toBeVisible({ timeout: 45_000 });
        await expect(step(page, 'media')).toHaveAttribute('data-status', 'warn');
        await expect(step(page, 'media').locator('.netcheck-detail')).toHaveText('Over TCP (UDP seems to be blocked)');
        await expect(page.locator('#netcheck-hints')).toContainText('UDP is blocked on your network');
    } finally {
        await closeContexts();
        await browser.close();
    }
});
