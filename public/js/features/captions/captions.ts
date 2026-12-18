// SPDX-License-Identifier: AGPL-3.0-only
// Live captions: a host or co-host turns them on for the meeting, which brings the captions agent (agent/main.py)
// into the room. The agent transcribes everyone's microphone and sends the text on CAPTION_TOPIC; it's shown
// over the stage with the speaker's name. Captions are on while the agent is in the room, so people who join
// later see them too. Anyone can hide them for themselves. If the agent summarizes meetings, it posts the summary in
// the chat once captions are turned off. If it translates captions, everyone tells it their UI language and reads
// each finished line in it, a moment after the original.
import {
    CAPTION_TOPIC,
    CAPTIONS_ATTRIBUTE,
    CAPTIONS_LANGUAGE_TOPIC,
    SUMMARY_ATTRIBUTE,
    TRANSLATION_ATTRIBUTE,
} from '../../../../shared/constants.ts';
import { hostAction } from '../../infrastructure/api.ts';
import { publishData } from '../../infrastructure/livekit/index.ts';
import { els, setPressed } from '../../common/dom.ts';
import { locale, onLanguageChanged, setI18n, t } from '../../common/i18n.ts';
import { onStateChange, state } from '../../core/state.ts';
import * as storage from '../../infrastructure/storage.ts';
import { confirmDialog } from '../../common/ui/confirm.ts';
import { toast } from '../../common/ui/toast.ts';
import { displayName, errorMessage, fireAndForget, guarded, parseCaption } from '../../common/utils.ts';
import type { Caption, ParticipantLike } from '../../common/utils.ts';
import { onDataMessage } from '../../core/messages.ts';
import type { DataMessageArgs } from '../../core/messages.ts';
import { appendFinalCaption, downloadCaptionTranscript } from './transcript.ts';

// A finished line stays this long; a line still being spoken goes away if nothing more arrives for INTERIM_MS.
const SHOW_MS = 6000;
const INTERIM_MS = 10_000;
const MAX_LINES = 3;
// Long lines show only their end, so the box doesn't fill the stage.
const SHOWN_CHARS = 220;
const MAX_ANNOUNCED = 20;

const decoder = new TextDecoder();
const encoder = new TextEncoder();
let on = false;
let shown = storage.getCaptionsShown();
let pending = false;
// The agent and language last sent, so a language is sent once to each agent.
let sharedLanguage = '';
interface Line {
    el: HTMLElement;
    text: HTMLElement;
    timer: number;
}

// `${identity}:${id}`, oldest first.
const lines = new Map<string, Line>();
const transcript = new Map<string, string>();

// Only an agent can carry this attribute: participants can't set their own attributes.
const isCaptioner = (p: ParticipantLike | null | undefined): boolean =>
    Boolean(p?.isAgent && p.attributes?.[CAPTIONS_ATTRIBUTE]);

export function renderCaptions(): void {
    const btn = els.btnCaptions;
    btn.hidden = !(state.capabilities.captions && (state.isModerator || on));
    btn.disabled = pending;
    setPressed(btn, on && shown, 'active');
    let tooltip = shown ? 'hide' : 'show';
    if (pending) tooltip = 'turningOn';
    else if (!on) tooltip = 'turnOnHost';
    else if (state.isModerator) tooltip = 'live';
    setI18n(btn, `[data-tooltip]room:captions.${tooltip}`);
    els.captions.hidden = !(on && shown);
    els.btnCaptionTranscript.hidden = !(state.capabilities.captions && transcript.size);
}

// Hosts and co-hosts get the captions controls.
onStateChange(['role'], () => renderCaptions());

function removeLine(key: string | undefined) {
    if (key === undefined) return;
    const line = lines.get(key);
    if (!line) return;
    clearTimeout(line.timer);
    line.el.remove();
    lines.delete(key);
}

function clearLines() {
    [...lines.keys()].forEach(removeLine);
}

function announce(name: string, text: string) {
    const p = document.createElement('p');
    p.textContent = `${name}: ${text}`;
    els.captionsLive.append(p);
    while (els.captionsLive.children.length > MAX_ANNOUNCED) els.captionsLive.firstElementChild?.remove();
}

function showCaption({ identity, id, text, final, language }: Caption, name: string) {
    const key = `${identity}:${id}`;
    let line = lines.get(key);
    // A translation replaces its line; one that comes after the line went away is no longer worth showing.
    if (!line && language) return;
    if (!line) {
        const el = document.createElement('p');
        el.className = 'caption';
        const who = document.createElement('span');
        who.className = 'caption-name';
        who.textContent = name;
        const what = document.createElement('span');
        what.className = 'caption-text';
        el.append(who, what);
        els.captions.append(el);
        line = { el, text: what, timer: 0 };
        lines.set(key, line);
        while (lines.size > MAX_LINES) removeLine(lines.keys().next().value);
    }
    line.text.textContent = text.length > SHOWN_CHARS ? `…${text.slice(-SHOWN_CHARS)}` : text;
    if (language) line.text.lang = language;
    else line.text.removeAttribute('lang');
    line.el.classList.toggle('interim', !final);
    clearTimeout(line.timer);
    line.timer = setTimeout(() => removeLine(key), final ? SHOW_MS : INTERIM_MS);
    if (final) announce(name, text);
}

function onCaptionMessage(...[payload, participant, _kind, topic]: DataMessageArgs) {
    const room = state.room;
    if (!room || topic !== CAPTION_TOPIC || !participant || !isCaptioner(participant)) return;
    const caption = parseCaption(decoder.decode(payload));
    if (!caption) return;
    const local = room.localParticipant;
    const speaker = caption.identity === local.identity ? local : room.remoteParticipants.get(caption.identity);
    if (!speaker || speaker.isAgent) return;
    // The downloaded transcript keeps what was said; translations are only shown, in the language they're for.
    if (caption.language) {
        if (shown && caption.language === locale()) {
            showCaption(caption, speaker === local ? t('common:you') : displayName(speaker));
        }
        return;
    }
    if (state.capabilities.captions && appendFinalCaption(transcript, participant.sid, caption, speaker)) {
        els.btnCaptionTranscript.hidden = false;
    }
    if (shown) showCaption(caption, speaker === local ? t('common:you') : displayName(speaker));
}

// Call when an agent joins, leaves or changes its attributes. Everyone is told when captions turn on or
// off (also on joining a meeting that has them on), since what they say is being transcribed, and whether an AI
// summary of it will be posted.
export function syncCaptions(): void {
    const agents = [...(state.room?.remoteParticipants.values() ?? [])].filter((p) => p.isAgent);
    const summary = (value: string) => agents.some((p) => p.attributes?.[SUMMARY_ATTRIBUTE] === value);
    const now = agents.some(isCaptioner);
    if (now !== on) {
        on = now;
        if (on) {
            const notice = t('room:captions.onNotice', { context: shown ? '' : 'hidden' });
            toast(summary('on') ? `${notice} ${t('room:captions.summaryNotice')}` : notice, 'info', 8000);
        } else {
            clearLines();
            if (state.room) toast(t(summary('writing') ? 'room:captions.offSummary' : 'room:captions.off'), 'info');
        }
    }
    shareLanguage();
    renderCaptions();
}

// Tells a captions agent that translates captions which language to translate them into: the UI language. Only the
// agent gets it.
function shareLanguage() {
    const room = state.room;
    const agent = [...(room?.remoteParticipants.values() ?? [])].find(
        (p) => isCaptioner(p) && p.attributes?.[TRANSLATION_ATTRIBUTE] === 'on',
    );
    const language = locale();
    const key = agent ? `${agent.identity}\n${language}` : '';
    if (!room || !agent || key === sharedLanguage) {
        sharedLanguage = key;
        return;
    }
    sharedLanguage = key;
    const payload = encoder.encode(JSON.stringify({ language }));
    publishData(room, payload, {
        reliable: true,
        topic: CAPTIONS_LANGUAGE_TOPIC,
        destinationIdentities: [agent.identity],
    }).catch((err: unknown) => {
        // Tried again on the agent's next change or a language change; meanwhile captions stay untranslated.
        sharedLanguage = '';
        console.warn('[captions] could not send the language to translate captions into', err);
    });
}

function setShown(value: boolean) {
    shown = value;
    storage.setCaptionsShown(value);
    if (!shown) clearLines();
    renderCaptions();
}

async function startCaptions() {
    const ok = await confirmDialog({
        title: t('room:captions.startTitle'),
        message: t('room:captions.startMessage'),
        confirmText: t('room:captions.startConfirm'),
    });
    if (!ok || !state.room) return;
    return guarded('captions', async () => {
        pending = true;
        renderCaptions();
        try {
            await hostAction(state.token, 'captions/start', {});
            if (!shown) setShown(true);
        } catch (err) {
            toast(errorMessage(err), 'error', 8000);
        } finally {
            pending = false;
            syncCaptions();
        }
    });
}

function stopCaptions() {
    return guarded('captions', async () => {
        try {
            await hostAction(state.token, 'captions/stop', {});
        } catch (err) {
            toast(errorMessage(err), 'error');
        }
    });
}

async function onCaptionsClick() {
    if (!state.room || pending) return;
    if (!on) return state.isModerator ? startCaptions() : undefined;
    if (!state.isModerator) return setShown(!shown);
    const choice = await confirmDialog({
        title: t('room:captions.manageTitle'),
        message: t('room:captions.manageMessage', { context: shown ? '' : 'hidden' }),
        confirmText: t('room:captions.turnOffAll'),
        altText: t(shown ? 'room:captions.hideForMe' : 'room:captions.showForMe'),
        danger: true,
    });
    if (!state.room) return;
    if (choice === 'alt') setShown(!shown);
    else if (choice) void stopCaptions();
}

export function resetCaptions() {
    on = false;
    pending = false;
    sharedLanguage = '';
    clearLines();
    transcript.clear();
    els.captionsLive.replaceChildren();
    renderCaptions();
}

export function initCaptions() {
    onDataMessage(CAPTION_TOPIC, onCaptionMessage);
    onLanguageChanged(shareLanguage);
    els.btnCaptions.addEventListener('click', fireAndForget(onCaptionsClick));
    els.btnCaptionTranscript.addEventListener('click', () => {
        if (state.room && state.capabilities.captions) downloadCaptionTranscript(transcript, state.room.name);
    });
}
