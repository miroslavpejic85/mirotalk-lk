// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from '@playwright/test';
import { ADMIN_API_KEY, OPEN_URL, closeContexts, openLobby } from './helpers.ts';

test.afterEach(closeContexts);

test('the admin API page tries requests with the key, and loads nothing from other sites', async ({ browser }) => {
    const page = await openLobby(browser, OPEN_URL);
    const elsewhere: string[] = [];
    const blocked: string[] = [];
    page.on('request', (req) => {
        if (!/^(?:data|blob):/.test(req.url()) && new URL(req.url()).origin !== OPEN_URL) elsewhere.push(req.url());
    });
    page.on('console', (msg) => {
        if (msg.text().includes('Content Security Policy')) blocked.push(msg.text());
    });
    await page.goto(`${OPEN_URL}/api/admin/docs`);

    const listMeetings = page.locator('#operations-Meetings-listMeetings');
    await listMeetings.locator('.opblock-summary-control').click();
    const status = listMeetings.locator('.live-responses-table .response .response-col_status');
    await listMeetings.getByRole('button', { name: 'Execute' }).click();
    await expect(status).toContainText('401');

    await page.locator('.auth-wrapper .authorize').first().click();
    await page.locator('.auth-container input').fill(ADMIN_API_KEY);
    await page.locator('.auth-container').getByRole('button', { name: 'Apply credentials' }).click();
    await page.locator('.auth-container').getByRole('button', { name: 'Close' }).click();
    await listMeetings.getByRole('button', { name: 'Execute' }).click();
    await expect(status).toContainText('200');
    await expect(listMeetings.locator('.live-responses-table')).toContainText('"meetings"');

    expect(elsewhere).toEqual([]);
    expect(blocked).toEqual([]);
    // Not kept in the browser: whoever opens the page next has to enter it again.
    await page.reload();
    await expect(page.locator('.auth-wrapper .authorize.unlocked').first()).toBeVisible();
});
