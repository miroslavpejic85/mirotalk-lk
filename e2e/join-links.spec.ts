// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Browser, Page } from '@playwright/test';
import { ADMIN_API_KEY, OPEN_URL, closeContexts, openLobby, uniqueRoom } from './helpers.ts';

test.afterEach(closeContexts);

// A link made by another server (an LMS...) through the admin API.
async function makeLink(request: APIRequestContext, room: string, role: string, name: string): Promise<string> {
    const res = await request.post(`${OPEN_URL}/api/admin/meetings/${room}/links`, {
        headers: { Authorization: `Bearer ${ADMIN_API_KEY}` },
        data: { role, name },
    });
    const body: { url: string } = await res.json();
    return body.url;
}

async function openLink(browser: Browser, url: string): Promise<Page> {
    const page = await openLobby(browser, OPEN_URL);
    await page.goto(url);
    return page;
}

test('a guest link waits for the host link, and the role survives a refresh', async ({ browser, request }) => {
    const room = uniqueRoom('links');
    const student = await openLink(browser, await makeLink(request, room, 'guest', 'Student'));
    await expect(student.locator('#name-input')).toHaveValue('Student');
    // People share the address they see: the ticket isn't in it anymore.
    expect(new URL(student.url()).hash).toBe('');
    await student.click('#join-btn');
    await expect(student.locator('#join-wait')).toBeVisible();

    const teacher = await openLink(browser, await makeLink(request, room, 'host', 'Teacher'));
    await teacher.click('#join-btn');
    await expect(teacher.locator('#host-badge')).toHaveText('Host');
    expect(teacher.url()).not.toContain('ticket');
    await expect(student.locator('#room')).toBeVisible();
    await expect(student.locator('#host-badge')).toBeHidden();

    // Without the host key either, the link alone gives the role back.
    await teacher.evaluate(() => localStorage.clear());
    await teacher.reload();
    await teacher.fill('#name-input', 'Teacher');
    await teacher.click('#join-btn');
    await expect(teacher.locator('#host-badge')).toHaveText('Host');
});
