// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { OPEN_URL, closeContexts, isPlaying, joinRoom, openLobby, uniqueRoom } from './helpers.ts';

test.afterEach(closeContexts);

// A short WebM with picture and sound, recorded in the page from the fake camera and microphone.
async function recordClip(page: Page, ms: number): Promise<Buffer> {
    const base64 = await page.evaluate(async (duration) => {
        const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
        const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
        const chunks: Blob[] = [];
        recorder.ondataavailable = (e) => chunks.push(e.data);
        const stopped = new Promise((resolve) => (recorder.onstop = resolve));
        recorder.start();
        await new Promise((resolve) => setTimeout(resolve, duration));
        recorder.stop();
        await stopped;
        stream.getTracks().forEach((track) => track.stop());
        const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
        let binary = '';
        for (const byte of bytes) binary += String.fromCharCode(byte);
        return btoa(binary);
    }, ms);
    return Buffer.from(base64, 'base64');
}

async function shareClip(page: Page, clip: Buffer) {
    await page.click('#btn-more');
    const chooser = page.waitForEvent('filechooser');
    await page.click('#btn-share-file');
    await (await chooser).setFiles({ name: 'clip.webm', mimeType: 'video/webm', buffer: clip });
}

test('a video file is shared like a screen, with its sound, until it ends or is stopped', async ({ browser }) => {
    const room = uniqueRoom('file-share');
    const host = await openLobby(browser, OPEN_URL);
    await joinRoom(host, { name: 'Host', room });
    const guest = await openLobby(browser, OPEN_URL, { room });
    await joinRoom(guest, { name: 'Guest' });
    const clip = await recordClip(host, 6000);

    const guestScreen = guest.locator('.tile.screen');
    const guestSounds = guest.locator('#audio-sink audio');
    await expect(guest.locator('.tile')).toHaveCount(2);
    const soundsBefore = await guestSounds.count();

    await shareClip(host, clip);
    await expect.poll(() => isPlaying(guestScreen.locator('video'))).toBe(true);
    await expect(guestSounds).toHaveCount(soundsBefore + 1);
    await expect(host.locator('#btn-screen')).toHaveAttribute('aria-pressed', 'true');

    // The screen share button says it stops it, and does.
    await expect(host.locator('#btn-screen')).toHaveAttribute('data-tooltip', 'Stop sharing');
    await host.click('#btn-screen');
    await expect(guestScreen).toHaveCount(0);
    await expect(guestSounds).toHaveCount(soundsBefore);
    await expect(host.locator('#btn-screen')).toHaveAttribute('aria-pressed', 'false');
    await expect(host.locator('#btn-screen')).toHaveAttribute('data-tooltip', 'Share screen');

    // So does the menu item that started it.
    const menuItem = host.locator('#btn-share-file');
    await shareClip(host, clip);
    await expect(guestScreen).toBeVisible();
    await host.click('#btn-more');
    await expect(menuItem).toHaveText('Stop the video file');
    await menuItem.click();
    await expect(guestScreen).toHaveCount(0);
    await expect(menuItem).toHaveText('Share a video file');

    // Otherwise it stops by itself when the video ends.
    await shareClip(host, clip);
    await expect(guestScreen).toBeVisible();
    await expect(guestScreen).toHaveCount(0, { timeout: 15_000 });
    await expect(host.locator('#btn-screen')).toHaveAttribute('aria-pressed', 'false');
    await expect(menuItem).toHaveText('Share a video file');
});

test('a video file can be stopped where the browser cannot share a screen (phones)', async ({ browser }) => {
    const host = await openLobby(browser, OPEN_URL);
    await host.addInitScript(() => {
        Object.defineProperty(MediaDevices.prototype, 'getDisplayMedia', { value: undefined });
    });
    await host.reload();
    await joinRoom(host, { name: 'Host', room: uniqueRoom('file-share-phone') });
    await expect(host.locator('#btn-screen')).toBeHidden();
    await shareClip(host, await recordClip(host, 8000));
    const screen = host.locator('.tile.screen');
    await expect(screen).toBeVisible();

    await host.click('#btn-more');
    await host.click('#btn-share-file');
    await expect(screen).toHaveCount(0, { timeout: 3000 });
});
