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

    const client = page.getByRole('dialog');
    const send = client.getByRole('button', { name: /^Send get request/i });
    await page.getByRole('button', { name: 'Test Request (get /meetings)' }).click();
    await send.click();
    await expect(client).toContainText('401 Unauthorized');
    await client.getByRole('button', { name: 'Close Client' }).click();

    await page.getByPlaceholder('Token').first().fill(ADMIN_API_KEY);
    await page.getByRole('button', { name: 'Test Request (get /meetings)' }).click();
    await send.click();
    await expect(client).toContainText('200 OK');
    await expect(client).toContainText('"meetings"');

    expect(elsewhere).toEqual([]);
    expect(blocked).toEqual([]);
    // Not kept in the browser: whoever opens the page next has to enter it again.
    await page.reload();
    await expect(page.getByPlaceholder('Token').first()).toHaveValue('');
    expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(ADMIN_API_KEY);
});
