// SPDX-License-Identifier: AGPL-3.0-only
import { buffer } from 'node:stream/consumers';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { AccessToken } from 'livekit-server-sdk';
import type { JoinInfo } from '../shared/api.ts';
import {
    CAPTIONS_ATTRIBUTE,
    CAPTIONS_LANGUAGE_TOPIC,
    CAPTION_TOPIC,
    CHAT_TOPIC,
    SUMMARY_ATTRIBUTE,
    TRANSLATION_ATTRIBUTE,
} from '../shared/constants.ts';
import { OPEN_URL, closeContexts, joinRoom, openLobby, uniqueRoom } from './helpers.ts';

test.afterEach(closeContexts);

// The test servers run without a speech worker. Advertise captions while keeping the real room and participant tokens.
async function enableCaptions(page: Page): Promise<void> {
    await page.route('**/api/token', async (route) => {
        const response = await route.fetch();
        const info: JoinInfo = await response.json();
        await route.fulfill({ response, json: { ...info, captions: true } });
    });
}

async function downloadTranscript(page: Page, room: string): Promise<Buffer> {
    await page.click('#btn-more');
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#btn-caption-transcript')]);
    expect(download.suggestedFilename()).toMatch(new RegExp(`^captions-${room}-.+\\.txt$`));
    return buffer(await download.createReadStream());
}

test('host and guest download final captions in order, even while hidden, until they leave', async ({ browser }) => {
    const room = uniqueRoom('captions');
    const host = await openLobby(browser, OPEN_URL);
    await enableCaptions(host);
    await joinRoom(host, { name: 'Zoë', room });
    const guest = await openLobby(browser, OPEN_URL, { room });
    await enableCaptions(guest);
    await joinRoom(guest, { name: 'René' });

    // A data-only LiveKit participant stands in for the captioning worker and sends its ordinary caption packets.
    const token = new AccessToken('devkey', 'secret', {
        identity: 'test-captioner',
        attributes: { [CAPTIONS_ATTRIBUTE]: 'test' },
    });
    token.kind = 'agent';
    token.addGrant({ room, roomJoin: true, agent: true, canPublishData: true });
    const agent = await host.evaluateHandle(
        async (jwt) => {
            if (!window.LivekitClient) throw new Error('LiveKit has not loaded');
            const connection = new window.LivekitClient.Room();
            await connection.connect('ws://localhost:7880', jwt, { autoSubscribe: false });
            return connection;
        },
        await token.toJwt(),
    );
    const send = (speaker: string, id: string, text: string, final: boolean) =>
        agent.evaluate(
            async (connection, packet) => {
                const person = [...connection.remoteParticipants.values()].find((p) => p.name === packet.speaker);
                if (!person) throw new Error(`Missing speaker: ${packet.speaker}`);
                const { id, text, final } = packet;
                const data = new TextEncoder().encode(JSON.stringify({ identity: person.identity, id, text, final }));
                await connection.localParticipant.publishData(data, { reliable: true, topic: packet.topic });
            },
            { speaker, id, text, final, topic: CAPTION_TOPIC },
        );

    await expect(guest.locator('#btn-captions')).toHaveAttribute('aria-pressed', 'true');
    await send('Zoë', '1', 'A draft', false);
    await expect(guest.locator('#captions .interim .caption-text')).toHaveText('A draft');
    await guest.click('#btn-more');
    await expect(guest.locator('#btn-caption-transcript')).toBeHidden();
    await guest.click('#btn-more');
    await guest.click('#btn-captions');
    await expect(guest.locator('#captions')).toBeHidden();

    await send('René', '1', 'Grüße 👋', true);
    await send('René', '1', 'Grüße 👋', true);
    await send('René', '2', 'Grüße 👋', true);
    await guest.click('#btn-more');
    await expect(guest.locator('#btn-caption-transcript')).toBeVisible();
    await guest.click('#btn-more');
    await expect(guest.locator('#captions .caption')).toHaveCount(0);

    // This final follows all earlier packets on the reliable channel, so both pages have received the whole batch.
    await guest.click('#btn-captions');
    await send('Zoë', '1', 'À bientôt!', true);
    await expect(guest.locator('#captions-live p').last()).toHaveText('Zoë: À bientôt!');
    await expect(host.locator('#captions-live p').last()).toHaveText('You: À bientôt!');
    await guest.click('#btn-captions');

    const expected = Buffer.from('René: Grüße 👋\nRené: Grüße 👋\nZoë: À bientôt!\n', 'utf8');
    expect(await downloadTranscript(host, room)).toEqual(expected);
    expect(await downloadTranscript(guest, room)).toEqual(expected);

    await guest.click('#btn-leave');
    await expect(guest.locator('#lobby')).toBeVisible();
    await joinRoom(guest, { name: 'René', room });
    await guest.click('#btn-more');
    await expect(guest.locator('#btn-caption-transcript')).toBeHidden();
    const longLine = 'Welcome back! '.repeat(60).trim();
    await send('Zoë', '3', longLine, true);
    await expect(guest.locator('#btn-caption-transcript')).toBeVisible();
    await guest.click('#btn-more');
    await agent.evaluate((connection) => connection.disconnect());
    await expect(guest.locator('#btn-captions')).toBeHidden();
    expect(await downloadTranscript(guest, room)).toEqual(Buffer.from(`Zoë: ${longLine}\n`));
});

test('everyone tells a translating agent their language and reads its translations in place of the line', async ({
    browser,
}) => {
    const room = uniqueRoom('translate');
    const host = await openLobby(browser, OPEN_URL);
    await enableCaptions(host);
    await joinRoom(host, { name: 'Zoë', room });
    const guest = await openLobby(browser, OPEN_URL, { room, locale: 'de-DE' });
    await enableCaptions(guest);
    await joinRoom(guest, { name: 'René' });

    // A data-only LiveKit participant stands in for the captions agent of a server with TRANSLATION_ENABLED.
    const token = new AccessToken('devkey', 'secret', {
        identity: 'test-translator',
        attributes: { [CAPTIONS_ATTRIBUTE]: 'test', [TRANSLATION_ATTRIBUTE]: 'on' },
    });
    token.kind = 'agent';
    token.addGrant({ room, roomJoin: true, agent: true, canPublishData: true });
    const agent = await host.evaluateHandle(
        async ({ jwt, topic }) => {
            if (!window.LivekitClient) throw new Error('LiveKit has not loaded');
            const connection = new window.LivekitClient.Room();
            const languages: Record<string, string> = {};
            connection.on('dataReceived', (payload, participant, _kind, received) => {
                if (received !== topic || !participant) return;
                const { language } = JSON.parse(new TextDecoder().decode(payload)) as { language: string };
                languages[participant.name ?? ''] = language;
            });
            await connection.connect('ws://localhost:7880', jwt, { autoSubscribe: false });
            return { connection, languages };
        },
        { jwt: await token.toJwt(), topic: CAPTIONS_LANGUAGE_TOPIC },
    );
    await expect.poll(() => agent.evaluate(({ languages }) => languages)).toEqual({ Zoë: 'en', René: 'de' });

    const send = (packet: { id: string; text: string; language?: string }) =>
        agent.evaluate(
            async ({ connection }, { packet, topic }) => {
                const people = [...connection.remoteParticipants.values()];
                const speaker = people.find((p) => p.name === 'Zoë');
                const reader = people.find((p) => p.name === 'René');
                if (!speaker || !reader) throw new Error('Missing participants');
                const caption = { identity: speaker.identity, final: true, ...packet };
                const data = new TextEncoder().encode(JSON.stringify(caption));
                const destinationIdentities = packet.language ? [reader.identity] : undefined;
                await connection.localParticipant.publishData(data, { reliable: true, topic, destinationIdentities });
            },
            { packet, topic: CAPTION_TOPIC },
        );

    await send({ id: '1', text: 'Good morning' });
    await expect(guest.locator('#captions .caption-text')).toHaveText('Good morning');
    await send({ id: '1', text: 'Guten Morgen', language: 'de' });
    await expect(guest.locator('#captions .caption-text')).toHaveText('Guten Morgen');
    await expect(guest.locator('#captions .caption-text')).toHaveAttribute('lang', 'de');
    await expect(guest.locator('#captions-live p').last()).toHaveText('Zoë: Guten Morgen');
    await expect(host.locator('#captions .caption-text')).toHaveText('Good morning');

    // A translation of a line that's no longer shown doesn't bring it back; the transcript keeps what was said.
    await send({ id: '2', text: 'Bis bald', language: 'de' });
    await send({ id: '3', text: 'See you' });
    await expect(guest.locator('#captions .caption-text')).toHaveText(['Guten Morgen', 'See you']);
    expect(await downloadTranscript(guest, room)).toEqual(Buffer.from('Zoë: Good morning\nZoë: See you\n'));
    await agent.evaluate(({ connection }) => connection.disconnect());
});

test('the AI summary is announced and posted in the chat when captions are turned off, even with chat off', async ({
    browser,
}) => {
    const room = uniqueRoom('summary');
    const host = await openLobby(browser, OPEN_URL);
    await enableCaptions(host);
    await joinRoom(host, { name: 'Zoë', room });
    const guest = await openLobby(browser, OPEN_URL, { room });
    await enableCaptions(guest);
    await joinRoom(guest, { name: 'René' });

    // Only hosts and co-hosts may write: the summary is shown all the same.
    await host.click('#btn-people');
    await host.click('#btn-people-more');
    await host.click('#btn-moderation');
    const chatOff = host.locator('#moderation-dialog [data-moderation="chatOff"]');
    const saved = host.waitForResponse((res) => res.url().endsWith('/api/host/moderation') && res.ok());
    await chatOff.click();
    await saved;
    await host.keyboard.press('Escape');
    await expect(guest.locator('#chat-input')).toBeDisabled();

    // A data-only LiveKit participant stands in for the captions agent of a server with SUMMARY_ENABLED.
    const token = new AccessToken('devkey', 'secret', {
        identity: 'test-summarizer',
        attributes: { [CAPTIONS_ATTRIBUTE]: 'test', [SUMMARY_ATTRIBUTE]: 'on' },
    });
    token.kind = 'agent';
    token.addGrant({ room, roomJoin: true, agent: true, canPublishData: true, canUpdateOwnMetadata: true });
    const agent = await guest.evaluateHandle(
        async (jwt) => {
            if (!window.LivekitClient) throw new Error('LiveKit has not loaded');
            const connection = new window.LivekitClient.Room();
            await connection.connect('ws://localhost:7880', jwt, { autoSubscribe: false });
            return connection;
        },
        await token.toJwt(),
    );
    await expect(guest.locator('#toasts')).toContainText('an AI summary of the meeting is posted in the chat');

    await agent.evaluate(
        async (connection, attributes) => {
            await connection.localParticipant.setAttributes(attributes);
        },
        { [CAPTIONS_ATTRIBUTE]: '', [SUMMARY_ATTRIBUTE]: 'writing' },
    );
    await expect(guest.locator('#btn-captions')).toBeHidden();
    await expect(guest.locator('#toasts')).toContainText('will be posted in the chat shortly');

    const summary = 'We agreed to ship on Friday.\nAction items:\n- Zoë: write the release notes';
    await agent.evaluate(
        async (connection, packet) => {
            await connection.localParticipant.sendText(packet.text, { topic: packet.topic });
        },
        { text: summary, topic: CHAT_TOPIC },
    );
    for (const page of [host, guest]) {
        if (await page.locator('#chat-panel').isHidden()) await page.click('#btn-chat');
        const message = page.locator('#chat-messages .msg-group', { hasText: 'ship on Friday' });
        await expect(message.locator('.msg-author')).toHaveText('AI summary');
        await expect(message.locator('.msg-text')).toHaveText(summary);
        // Not someone to write to.
        await expect(message.locator('.msg-dm')).toBeHidden();
    }
    await agent.evaluate((connection) => connection.disconnect());
});
