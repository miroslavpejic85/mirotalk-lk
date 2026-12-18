# SPDX-License-Identifier: AGPL-3.0-only
"""MiroTalk LK live captions: a LiveKit Agents worker that transcribes everyone's microphone in a meeting.

The app dispatches it to a room (by CAPTIONS_AGENT_NAME) when a host turns captions on. In the room it sets
its `captions` attribute, which is how browsers know captions are on, and sends every transcript as JSON
`{identity, id, text, final}` on the `mirotalk-lk.caption` data topic (see shared/constants.ts). Lines with
the same `id` are updates of one utterance until `final`. It leaves when the host turns captions off or
when everyone else has left.

AI meeting summary (optional, SUMMARY_ENABLED): the agent keeps every finished line. When a host turns captions
off, it asks an OpenAI-compatible LLM (LLM_BASE_URL / LLM_MODEL: OpenAI, Groq, a self-hosted Ollama or vLLM...)
for a summary with action items and posts it in the chat before leaving. When the meeting ends with captions on,
there's no one left to read it, so the summary only goes to the transcript.ready webhook: if the app asks for it
(the job's metadata), the agent sends it the transcript and summary at APP_URL, signed with the LiveKit API key.

Translated captions (optional, TRANSLATION_ENABLED): browsers send the agent their UI language on the
`mirotalk-lk.captions.language` topic. Each finished line is translated by the same LLM once per language in use
(other than the one spoken) and sent, as `{identity, id, text, final, language}`, only to the people using it.

Speech-to-text (STT_PROVIDER):
  whisper   any OpenAI-compatible /v1/audio/transcriptions endpoint: self-hosted Whisper (Speaches,
            whisper.cpp, LocalAI, vLLM...) or hosted Whisper (Groq, OpenAI whisper-1). Whisper isn't
            streaming: Silero VAD finds the utterances, the one being spoken is transcribed again every
            WHISPER_INTERIM_S seconds (shown as it grows) and once more when the speaker pauses.
  openai    OpenAI realtime transcription (gpt-4o-mini-transcribe), streaming.
  deepgram  Deepgram (nova-3), streaming.

Run `python main.py dev` locally or `python main.py start` in production.
"""

import asyncio
import base64
import collections
import hashlib
import json
import logging
import os
import re
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path

from dotenv import load_dotenv
from livekit import api, rtc
from livekit.agents import AgentServer, APIConnectOptions, AutoSubscribe, JobContext, JobProcess, cli, stt, utils, vad
from livekit.plugins import silero

# Local development: the app's .env (one level up). Variables already set in the environment win.
load_dotenv(Path(__file__).resolve().parent.parent / ".env")

# Must match CAPTIONS_ATTRIBUTE / CAPTION_TOPIC / SUMMARY_ATTRIBUTE / CAPTIONS_STOP_TOPIC / CHAT_TOPIC /
# TRANSLATION_ATTRIBUTE / CAPTIONS_LANGUAGE_TOPIC in shared/constants.ts.
CAPTIONS_ATTRIBUTE = "captions"
CAPTION_TOPIC = "mirotalk-lk.caption"
SUMMARY_ATTRIBUTE = "summary"
STOP_TOPIC = "mirotalk-lk.captions.stop"
CHAT_TOPIC = "lk.chat"
TRANSLATION_ATTRIBUTE = "translation"
LANGUAGE_TOPIC = "mirotalk-lk.captions.language"
TEXT_MAX = 1000
# A BCP 47 tag such as "de" or "pt-BR", as browsers send them (shared/languages.ts).
LANGUAGE_RE = re.compile(r"^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$")
# LLM requests running at once for translations, so a busy meeting doesn't flood the LLM.
TRANSLATION_CONCURRENCY = 8
# The chat shows messages up to this long (MAX_MESSAGE in public/js/features/chat/transport.ts).
CHAT_MAX = 2000
# What the app accepts in a transcript report (TRANSCRIPT_LIMITS in src/validation.ts).
TRANSCRIPT_MAX_LINES = 10_000
NAME_MAX = 128
SUMMARY_MAX = 4000
# Less than this isn't worth a summary.
SUMMARY_MIN_WORDS = 25
# Browsers name a chat message's sender from the room, so the agent stays a moment after posting the summary.
CHAT_LINGER_S = 5.0
REPORT_TIMEOUT_S = 15.0
RETRY_DELAY_S = 5.0
SAMPLE_RATE = 16000
# Whisper: someone talking without a pause still gets a finished line this often.
MAX_UTTERANCE_S = 8.0
# Audio kept from just before the VAD noticed speech, so the first word isn't cut off.
PREROLL_S = 0.5
# Whisper on a CPU can take seconds per request. One that times out keeps running on the server, so
# retrying it (the SDK retries 3 times by default) only piles more work on a server that is already busy.
WHISPER_CONN_OPTIONS = APIConnectOptions(max_retry=0)

PROVIDERS = ("whisper", "openai", "deepgram")
DEFAULT_MODELS = {
    "whisper": "Systran/faster-whisper-small",
    "openai": "gpt-4o-mini-transcribe",
    "deepgram": "nova-3",
}

logger = logging.getLogger("mirotalk-lk-captions")


def env(name: str, default: str = "") -> str:
    return os.environ.get(name, "").strip() or default


def env_number(name: str, default: float, *, minimum: float, maximum: float, integer: bool = False) -> float:
    """A number setting in [minimum, maximum]; anything else stops the worker with a message saying what to fix."""
    raw = env(name, str(default))
    try:
        value = int(raw) if integer else float(raw)
    except ValueError:
        value = None
    if value is None or not minimum <= value <= maximum:
        kind = "a whole number" if integer else "a number"
        raise SystemExit(f"{name} must be {kind} from {minimum:g} to {maximum:g} (got {raw!r})")
    return value


def env_bool(name: str, default: bool) -> bool:
    raw = env(name, str(default)).lower()
    if raw not in ("true", "false"):
        raise SystemExit(f"{name} must be true or false (got {raw!r})")
    return raw == "true"


@dataclass(frozen=True)
class Settings:
    """The worker's configuration, read once from the environment (see .env.example)."""

    agent_name: str = "mirotalk-lk-captions"
    provider: str = "whisper"
    model: str = DEFAULT_MODELS["whisper"]
    # A language code such as "en" or "de", or "auto" to detect it (Deepgram: nova-3's "multi").
    language: str = "en"
    # Whisper: how often the utterance being spoken is transcribed again; 0 shows lines only once finished.
    whisper_interim_s: float = 2.0
    # Processes kept ready for new meetings; each runs one meeting.
    idle_processes: int = 1
    api_key: str = ""
    base_url: str = ""
    # The whisper service in docker-compose; WHISPER_URL is set where it runs elsewhere.
    whisper_url: str = "http://whisper:8000/v1"
    # AI meeting summary through an OpenAI-compatible chat completions API (LLM_BASE_URL empty: OpenAI).
    summary: bool = False
    llm_model: str = "gpt-4o-mini"
    llm_api_key: str = ""
    llm_base_url: str = ""
    summary_timeout_s: float = 120.0
    # The longest transcript sent to the LLM; longer ones keep their start and end. Keep it within the model's
    # context (about 4 characters a token; Ollama's default context is small, see OLLAMA_CONTEXT_LENGTH).
    summary_max_chars: int = 32_000
    # Translated captions through the same LLM: each finished line, once per language in use.
    translation: bool = False
    translation_timeout_s: float = 15.0
    # The app, as the agent reaches it, for the transcript.ready webhook. Empty: no transcript is sent.
    app_url: str = ""

    @property
    def auto_language(self) -> bool:
        return self.language.lower() == "auto"

    @classmethod
    def from_env(cls) -> "Settings":
        provider = env("STT_PROVIDER", cls.provider).lower()
        if provider not in PROVIDERS:
            raise SystemExit(f"STT_PROVIDER must be one of: {', '.join(PROVIDERS)} (got {provider!r})")
        return cls(
            agent_name=env("CAPTIONS_AGENT_NAME", cls.agent_name),
            provider=provider,
            model=env("STT_MODEL", DEFAULT_MODELS[provider]),
            language=env("STT_LANGUAGE", cls.language),
            whisper_interim_s=env_number(
                "WHISPER_INTERIM_S", cls.whisper_interim_s, minimum=0, maximum=MAX_UTTERANCE_S
            ),
            idle_processes=int(
                env_number("CAPTIONS_IDLE_PROCESSES", cls.idle_processes, minimum=0, maximum=64, integer=True)
            ),
            api_key=env("STT_API_KEY"),
            base_url=env("STT_BASE_URL"),
            whisper_url=env("WHISPER_URL", cls.whisper_url),
            summary=env_bool("SUMMARY_ENABLED", cls.summary),
            llm_model=env("LLM_MODEL", cls.llm_model),
            llm_api_key=env("LLM_API_KEY"),
            llm_base_url=env("LLM_BASE_URL"),
            summary_timeout_s=env_number("SUMMARY_TIMEOUT_S", cls.summary_timeout_s, minimum=5, maximum=600),
            summary_max_chars=int(
                env_number("SUMMARY_MAX_CHARS", cls.summary_max_chars, minimum=2000, maximum=1_000_000, integer=True)
            ),
            translation=env_bool("TRANSLATION_ENABLED", cls.translation),
            translation_timeout_s=env_number(
                "TRANSLATION_TIMEOUT_S", cls.translation_timeout_s, minimum=1, maximum=120
            ),
            app_url=env("APP_URL").rstrip("/"),
        )


def create_stt(settings: Settings) -> stt.STT:
    optional = {
        **({"api_key": settings.api_key} if settings.api_key else {}),
        **({"base_url": settings.base_url} if settings.base_url else {}),
    }

    if settings.provider == "deepgram":
        from livekit.plugins import deepgram

        return deepgram.STT(
            model=settings.model,
            language="multi" if settings.auto_language else settings.language,
            interim_results=True,
            punctuate=True,
            smart_format=True,
            **optional,
        )

    from livekit.plugins import openai

    language = {"detect_language": True} if settings.auto_language else {"language": settings.language}

    if settings.provider == "openai":
        return openai.STT(model=settings.model, use_realtime=True, **language, **optional)

    if settings.provider == "whisper":
        # Self-hosted servers usually ignore the API key, but the OpenAI client needs one.
        return openai.STT(
            model=settings.model,
            use_realtime=False,
            base_url=settings.base_url or settings.whisper_url,
            api_key=settings.api_key or "not-needed",
            **language,
        )

    raise ValueError(f"unknown speech-to-text provider {settings.provider!r}")


def is_agent(participant: rtc.Participant) -> bool:
    return participant.kind == rtc.ParticipantKind.PARTICIPANT_KIND_AGENT


def frame_seconds(frame: rtc.AudioFrame) -> float:
    return frame.samples_per_channel / frame.sample_rate


@dataclass(frozen=True)
class Line:
    identity: str
    name: str
    text: str
    at: float


def iso(timestamp: float) -> str:
    return datetime.fromtimestamp(timestamp, UTC).isoformat().replace("+00:00", "Z")


@dataclass
class Transcript:
    """Every finished line while captions are on, for the summary and the transcript.ready webhook."""

    lines: list[Line] = field(default_factory=list)
    started_at: float = field(default_factory=time.time)
    max_lines: int = TRANSCRIPT_MAX_LINES

    def add(self, identity: str, name: str, text: str, at: float | None = None) -> None:
        if len(self.lines) >= self.max_lines:
            return
        self.lines.append(Line(identity, (name or identity)[:NAME_MAX], text[:TEXT_MAX], at or time.time()))

    @property
    def words(self) -> int:
        return sum(len(line.text.split()) for line in self.lines)

    def text(self, max_chars: int) -> str:
        """The transcript as `Name: text` lines. A longer one keeps its start and end, where meetings set out
        what they're about and agree on what to do."""
        full = "\n".join(f"{line.name}: {line.text}" for line in self.lines)
        if len(full) <= max_chars:
            return full
        half = max_chars // 2
        return f"{full[:half]}\n[...]\n{full[-half:]}"

    def report(self, room: str, sid: str, reason: str, summary: str | None) -> dict:
        """The body of the app's POST /api/webhooks/transcript (checked by parseTranscriptReport)."""
        return {
            "room": room,
            "sid": sid,
            "reason": reason,
            "startedAt": iso(self.started_at),
            "endedAt": iso(time.time()),
            "lines": [
                {"identity": line.identity, "name": line.name, "text": line.text, "at": iso(line.at)}
                for line in self.lines
            ],
            "summary": summary[:SUMMARY_MAX] if summary else None,
        }


class Captions:
    """Sends one speaker's captions to the room; finished lines also go to the transcript and the translator."""

    def __init__(
        self,
        room: rtc.Room,
        identity: str,
        transcript: Transcript | None = None,
        translator: "Translator | None" = None,
    ):
        self.room = room
        self.identity = identity
        self.transcript = transcript
        self.translator = translator

    async def send(self, segment: str, text: str, final: bool, language: str = "") -> None:
        """`language` is the one the speech-to-text service heard, when it says (empty: unknown)."""
        text = " ".join(text.split())[-TEXT_MAX:]
        if not text:
            return
        if final and self.transcript is not None:
            speaker = self.room.remote_participants.get(self.identity)
            self.transcript.add(self.identity, speaker.name if speaker else "", text)
        caption = {"identity": self.identity, "id": segment, "text": text, "final": final}
        try:
            await self.room.local_participant.publish_data(json.dumps(caption), reliable=True, topic=CAPTION_TOPIC)
        except Exception as err:  # the room is closing
            logger.debug("could not send a caption: %s", err)
        if final and self.translator is not None:
            self.translator.translate(self.identity, segment, text, language)


def heard_language(alternative: stt.SpeechData) -> str:
    """The language a transcript is in, as a BCP 47 tag, when the speech-to-text service says (else empty)."""
    language = str(getattr(alternative, "language", "") or "")
    return language if LANGUAGE_RE.match(language) else ""


async def stream_captions(engine: stt.STT, audio: rtc.AudioStream, captions: Captions) -> None:
    """Streaming providers send partial and final transcripts themselves. A failing service is retried."""
    stream: stt.SpeechStream | None = None

    async def pump() -> None:
        async for event in audio:
            if stream:
                stream.push_frame(event.frame)
        if stream:
            stream.end_input()

    async def forward(current: stt.SpeechStream) -> None:
        segment = utils.shortuuid()
        async for event in current:
            final = event.type == stt.SpeechEventType.FINAL_TRANSCRIPT
            if not (final or event.type == stt.SpeechEventType.INTERIM_TRANSCRIPT) or not event.alternatives:
                continue
            await captions.send(segment, event.alternatives[0].text, final, heard_language(event.alternatives[0]))
            if final:
                segment = utils.shortuuid()

    pump_task = asyncio.create_task(pump())
    try:
        while not pump_task.done():
            stream = engine.stream()
            try:
                await forward(stream)
            except Exception as err:
                logger.warning("speech-to-text failed for %s, retrying: %s", captions.identity, err)
            finally:
                closing, stream = stream, None
                await closing.aclose()
            if not pump_task.done():
                await asyncio.sleep(RETRY_DELAY_S)
    finally:
        pump_task.cancel()


@dataclass(frozen=True)
class Utterance:
    """Audio of one line to transcribe: `segment` identifies the line, `final` marks its finished version."""

    segment: str
    frames: list[rtc.AudioFrame]
    final: bool


class UtteranceSegmenter:
    """Splits one speaker's audio into utterances from the VAD's start and end of speech.

    While someone speaks, an interim utterance (everything said so far) is returned every `interim_s`; the
    finished one when they pause or after `max_s`. Audio from just before speech started is kept (`preroll_s`)
    so the first word isn't cut off. It does no I/O, so the timing rules can be tested on their own.
    """

    def __init__(
        self,
        *,
        interim_s: float,
        max_s: float = MAX_UTTERANCE_S,
        preroll_s: float = PREROLL_S,
        new_id: Callable[[], str] = utils.shortuuid,
    ):
        self.interim_s = interim_s
        self.max_s = max_s
        self.preroll_s = preroll_s
        self.new_id = new_id
        self.speaking = False
        self._preroll: collections.deque[rtc.AudioFrame] = collections.deque()
        self._preroll_duration = 0.0
        self._reset()

    def _reset(self) -> None:
        self._frames: list[rtc.AudioFrame] = []
        self._duration = 0.0
        self._last_interim = 0.0
        self._segment = self.new_id()

    def start_speech(self) -> None:
        if self.speaking:
            return
        self.speaking = True
        self._frames = list(self._preroll)
        self._duration = self._preroll_duration
        self._preroll.clear()
        self._preroll_duration = 0.0

    def end_speech(self) -> Utterance | None:
        if not self.speaking:
            return None
        self.speaking = False
        return self.finish()

    def push(self, frame: rtc.AudioFrame, *, can_interim: bool = True) -> Utterance | None:
        """Adds a frame; returns an utterance to transcribe when one is due. `can_interim` is False while an
        earlier request for this speaker is still running, so a slow server isn't flooded."""
        seconds = frame_seconds(frame)
        if not self.speaking:
            self._preroll.append(frame)
            self._preroll_duration += seconds
            while self._preroll and self._preroll_duration > self.preroll_s:
                self._preroll_duration -= frame_seconds(self._preroll.popleft())
            return None
        self._frames.append(frame)
        self._duration += seconds
        if self._duration >= self.max_s:
            return self.finish()
        if can_interim and self.interim_s > 0 and self._duration - self._last_interim >= self.interim_s:
            self._last_interim = self._duration
            return Utterance(self._segment, list(self._frames), final=False)
        return None

    def finish(self) -> Utterance | None:
        """Ends the current utterance (if anything was said) and starts a new one."""
        utterance = Utterance(self._segment, self._frames, final=True) if self._frames else None
        self._reset()
        return utterance


async def utterance_captions(
    engine: stt.STT, vad_model: vad.VAD, audio: rtc.AudioStream, captions: Captions, *, interim_s: float
) -> None:
    """Whisper: transcribes each utterance the VAD finds (see UtteranceSegmenter for when)."""
    vad_stream = vad_model.stream()
    segmenter = UtteranceSegmenter(interim_s=interim_s)
    finished: set[str] = set()
    running: set[asyncio.Task] = set()

    async def recognize(utterance: Utterance) -> None:
        try:
            event = await engine.recognize(utterance.frames, conn_options=WHISPER_CONN_OPTIONS)
        except Exception as err:
            if utterance.final:
                logger.warning("speech-to-text failed for %s: %s", captions.identity, err)
            return
        # A partial transcript that comes back after the finished one would replace it.
        if event.alternatives and (utterance.final or utterance.segment not in finished):
            alternative = event.alternatives[0]
            await captions.send(utterance.segment, alternative.text, utterance.final, heard_language(alternative))

    def run(utterance: Utterance | None) -> None:
        if utterance is None:
            return
        if utterance.final:
            finished.add(utterance.segment)
        task = asyncio.create_task(recognize(utterance))
        running.add(task)
        task.add_done_callback(running.discard)

    async def read_vad() -> None:
        async for event in vad_stream:
            if event.type == vad.VADEventType.START_OF_SPEECH:
                segmenter.start_speech()
            elif event.type == vad.VADEventType.END_OF_SPEECH:
                run(segmenter.end_speech())

    vad_task = asyncio.create_task(read_vad())
    try:
        async for event in audio:
            vad_stream.push_frame(event.frame)
            run(segmenter.push(event.frame, can_interim=not running))
        run(segmenter.finish())
        await asyncio.gather(*running, return_exceptions=True)
    finally:
        vad_task.cancel()
        for task in list(running):
            task.cancel()
        await vad_stream.aclose()


async def transcribe(
    engine: stt.STT, vad_model: vad.VAD | None, track: rtc.Track, captions: Captions, settings: Settings
) -> None:
    """Captions one microphone track until it's unsubscribed."""
    audio = rtc.AudioStream(track, sample_rate=SAMPLE_RATE, num_channels=1)
    try:
        if engine.capabilities.streaming:
            await stream_captions(engine, audio, captions)
        else:
            await utterance_captions(engine, vad_model, audio, captions, interim_s=settings.whisper_interim_s)
    finally:
        await audio.aclose()


SUMMARY_PROMPT = f"""You summarize meeting transcripts. Each line of the transcript is "Name: what they said".
It comes from automatic speech recognition, so expect some misheard words.

Write in the language most of the meeting was held in. Reply in plain text, without Markdown (no headings, bold or
tables), in at most {CHAT_MAX - 200} characters:
- first a short summary of what was discussed and decided, in a few sentences or "- " points;
- then a line "Action items:" (in the meeting's language) followed by one "- " line per task, with who will do
  it when that was said. If there were none, say so in one line.
Only use what is in the transcript: never invent names, numbers, dates or decisions."""


def create_llm(settings: Settings, timeout: float | None = None):
    from openai import AsyncOpenAI

    # Self-hosted servers usually ignore the API key, but the OpenAI client needs one.
    return AsyncOpenAI(
        api_key=settings.llm_api_key or ("not-needed" if settings.llm_base_url else None),
        base_url=settings.llm_base_url or None,
        timeout=timeout or settings.summary_timeout_s,
        max_retries=1,
    )


def without_thinking(text: str) -> str:
    # Reasoning models (e.g. DeepSeek-R1 on Ollama) may think out loud first.
    return text.split("</think>", 1)[1].strip() if "</think>" in text else text


def worth_summarizing(settings: Settings, transcript: Transcript) -> bool:
    return settings.summary and transcript.words >= SUMMARY_MIN_WORDS


async def summarize(settings: Settings, transcript: Transcript, llm=None) -> str | None:
    """The meeting's summary with action items, or None (nothing worth summarizing, or the LLM failed)."""
    if not worth_summarizing(settings, transcript):
        return None
    client = llm or create_llm(settings)
    try:
        response = await client.chat.completions.create(
            model=settings.llm_model,
            messages=[
                {"role": "system", "content": SUMMARY_PROMPT},
                {"role": "user", "content": transcript.text(settings.summary_max_chars)},
            ],
            temperature=0.2,
        )
        text = (response.choices[0].message.content or "").strip()
    except Exception as err:
        logger.warning("the meeting summary failed (%s at %s): %s", settings.llm_model, settings.llm_base_url, err)
        return None
    finally:
        if llm is None:
            await client.close()
    return without_thinking(text)[:CHAT_MAX] or None


async def post_summary(room: rtc.Room, summary: str) -> None:
    """Posts the summary in the chat, to everyone, as a chat message from the agent."""
    try:
        await room.local_participant.send_text(summary[:CHAT_MAX], topic=CHAT_TOPIC)
        await asyncio.sleep(CHAT_LINGER_S)
    except Exception as err:  # the room is closing
        logger.warning("could not post the meeting summary: %s", err)


TRANSLATION_PROMPT = """You translate live meeting captions, made by speech recognition, into the language with the
BCP 47 tag {language}. Reply with the translation only: no quotes, notes or explanations. Keep people's names as they
are. If the text is already in that language, reply with it unchanged."""


def same_language(a: str, b: str) -> bool:
    """Whether two BCP 47 tags name the same language (e.g. "pt" and "pt-BR"): a reader doesn't need it translated."""
    return a.split("-")[0].lower() == b.split("-")[0].lower()


class Translator:
    """Translates finished lines into the UI languages of the people in the meeting, once per language, and sends
    each translation only to the people who read that language. Browsers tell it their language (set_language)."""

    def __init__(self, room: rtc.Room, settings: Settings, *, spoken: str = "", llm=None):
        self.room = room
        self.settings = settings
        # The language people speak, when STT_LANGUAGE sets it; else the one the speech-to-text service heard.
        self.spoken = spoken
        self.languages: dict[str, str] = {}
        self._llm = llm
        self._own_llm = llm is None
        self._running: set[asyncio.Task] = set()
        self._limit = asyncio.Semaphore(TRANSLATION_CONCURRENCY)

    def set_language(self, identity: str, payload: bytes) -> None:
        """A browser's `{"language": "de"}`; the sender is who LiveKit says sent it, so nobody speaks for others."""
        try:
            data = json.loads(payload)
        except ValueError:
            return
        language = data.get("language") if isinstance(data, dict) else None
        if isinstance(language, str) and LANGUAGE_RE.match(language):
            self.languages[identity] = language

    def forget(self, identity: str) -> None:
        self.languages.pop(identity, None)

    def readers(self, heard: str = "") -> dict[str, list[str]]:
        """Who needs a line translated, by language: everyone whose language isn't the one spoken."""
        spoken = heard or self.spoken
        groups: dict[str, list[str]] = {}
        for identity, language in self.languages.items():
            if not (spoken and same_language(language, spoken)):
                groups.setdefault(language, []).append(identity)
        return groups

    def translate(self, identity: str, segment: str, text: str, heard: str = "") -> None:
        """Starts translating a finished line; captions keep flowing meanwhile."""
        for language, readers in self.readers(heard).items():
            task = asyncio.create_task(self._send(identity, segment, text, language, readers))
            self._running.add(task)
            task.add_done_callback(self._running.discard)

    async def _send(self, identity: str, segment: str, text: str, language: str, readers: list[str]) -> None:
        translated = await self.translation(text, language)
        if not translated:
            return
        caption = {"identity": identity, "id": segment, "text": translated, "final": True, "language": language}
        try:
            await self.room.local_participant.publish_data(
                json.dumps(caption), reliable=True, destination_identities=readers, topic=CAPTION_TOPIC
            )
        except Exception as err:  # the room is closing
            logger.debug("could not send a translated caption: %s", err)

    async def translation(self, text: str, language: str) -> str | None:
        """`text` in `language`, or None when the LLM failed (people then keep reading the original)."""
        async with self._limit:
            if self._llm is None:
                self._llm = create_llm(self.settings, self.settings.translation_timeout_s)
            try:
                response = await self._llm.chat.completions.create(
                    model=self.settings.llm_model,
                    messages=[
                        {"role": "system", "content": TRANSLATION_PROMPT.format(language=language)},
                        {"role": "user", "content": text},
                    ],
                    temperature=0,
                )
                answer = response.choices[0].message.content or ""
            except Exception as err:
                logger.warning("translating a caption into %s failed (%s): %s", language, self.settings.llm_model, err)
                return None
        return " ".join(without_thinking(answer).split())[-TEXT_MAX:] or None

    async def aclose(self) -> None:
        running = list(self._running)
        for task in running:
            task.cancel()
        await asyncio.gather(*running, return_exceptions=True)
        if self._own_llm and self._llm is not None:
            await self._llm.close()


def signed_headers(body: bytes) -> dict[str, str]:
    """Signs a request to the app like LiveKit signs its webhooks: a token from the LiveKit API key and secret
    (LIVEKIT_API_KEY / LIVEKIT_API_SECRET) with the body's hash."""
    digest = base64.b64encode(hashlib.sha256(body).digest()).decode()
    token = api.AccessToken().with_ttl(timedelta(minutes=5)).with_sha256(digest).to_jwt()
    return {"Content-Type": "application/webhook+json", "Authorization": token}


async def report_transcript(settings: Settings, report: dict) -> None:
    """Sends the transcript and summary to the app, which forwards them as the transcript.ready webhook."""
    import aiohttp

    body = json.dumps(report).encode()
    url = f"{settings.app_url}/api/webhooks/transcript"
    try:
        async with (
            aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=REPORT_TIMEOUT_S)) as session,
            session.post(url, data=body, headers=signed_headers(body)) as response,
        ):
            if response.status >= 300:
                logger.warning("the app refused the transcript (%s): %s", response.status, await response.text())
    except Exception as err:
        logger.warning("could not send the transcript to %s: %s", url, err)


@dataclass(frozen=True)
class JobOptions:
    """What the app tells the agent it dispatches (CaptionsJobMetadata in src/services/captions.ts)."""

    transcript_webhook: bool = False

    @classmethod
    def from_metadata(cls, metadata: str | None) -> "JobOptions":
        try:
            data = json.loads(metadata or "{}")
        except ValueError:
            data = {}
        return cls(transcript_webhook=isinstance(data, dict) and data.get("transcriptWebhook") is True)


async def wrap_up(
    room: rtc.Room,
    settings: Settings,
    options: JobOptions,
    transcript: Transcript,
    *,
    reason: str,
    post_in_chat: bool,
    sid: str = "",
) -> None:
    """Once captions end: the summary (in the chat when people are still there) and the transcript webhook."""
    report = bool(options.transcript_webhook and settings.app_url and transcript.lines)
    # Nobody would read a summary of a meeting that ended without the webhook.
    summary = await summarize(settings, transcript) if post_in_chat or report else None
    if summary and post_in_chat:
        await post_summary(room, summary)
    if report:
        await report_transcript(settings, transcript.report(room.name, sid, reason, summary))


SETTINGS = Settings.from_env()


def prewarm(proc: JobProcess) -> None:
    # Whisper isn't streaming: the VAD finds where utterances start and end. A short pause ends a line.
    proc.userdata["vad"] = silero.VAD.load(min_silence_duration=0.4) if SETTINGS.provider == "whisper" else None


server = AgentServer(
    setup_fnc=prewarm,
    num_idle_processes=SETTINGS.idle_processes,
    # A meeting that ends (the room is closed) ends the job: its summary and transcript are sent while it shuts down.
    shutdown_process_timeout=REPORT_TIMEOUT_S + 10 + (SETTINGS.summary_timeout_s * 2 if SETTINGS.summary else 0),
)


@server.rtc_session(agent_name=SETTINGS.agent_name)
async def entrypoint(ctx: JobContext) -> None:
    settings = SETTINGS
    engine = create_stt(settings)
    vad_model = ctx.proc.userdata.get("vad")
    options = JobOptions.from_metadata(ctx.job.metadata)
    transcript = Transcript()
    translator = (
        Translator(ctx.room, settings, spoken="" if settings.auto_language else settings.language)
        if settings.translation
        else None
    )
    tasks: dict[str, asyncio.Task] = {}
    finishing: asyncio.Task | None = None
    turning_off: asyncio.Task | None = None
    room_sid = ""

    def start(track: rtc.Track, publication: rtc.RemoteTrackPublication, participant: rtc.RemoteParticipant):
        if (
            track.kind != rtc.TrackKind.KIND_AUDIO
            or publication.source != rtc.TrackSource.SOURCE_MICROPHONE
            or is_agent(participant)
            or publication.sid in tasks
            or finishing
        ):
            return
        captions = Captions(ctx.room, participant.identity, transcript, translator)
        task = asyncio.create_task(transcribe(engine, vad_model, track, captions, settings))
        tasks[publication.sid] = task

        def forget(done: asyncio.Task, sid: str = publication.sid) -> None:
            # The track may have been unsubscribed and subscribed again meanwhile, with a new task.
            if tasks.get(sid) is done:
                del tasks[sid]

        task.add_done_callback(forget)

    def stop(_track, publication: rtc.RemoteTrackPublication, _participant):
        task = tasks.pop(publication.sid, None)
        if task:
            task.cancel()

    async def stop_all():
        running = list(tasks.values())
        for task in running:
            task.cancel()
        await asyncio.gather(*running, return_exceptions=True)

    def finish(reason: str, *, post_in_chat: bool) -> asyncio.Task:
        """Stops captioning and wraps up, once: later calls get the same task."""
        nonlocal finishing
        if finishing is None:

            async def run():
                await stop_all()
                await wrap_up(
                    ctx.room, settings, options, transcript, reason=reason, post_in_chat=post_in_chat, sid=room_sid
                )

            finishing = asyncio.create_task(run())
        return finishing

    async def turn_off():
        # Browsers show captions as off from here, and that a summary is on its way.
        writing = worth_summarizing(settings, transcript)
        try:
            await ctx.room.local_participant.set_attributes(
                {CAPTIONS_ATTRIBUTE: "", SUMMARY_ATTRIBUTE: "writing" if writing else ""}
            )
        except Exception as err:
            logger.warning("could not clear the captions attribute: %s", err)
        try:
            await finish("captions_off", post_in_chat=True)
        finally:
            ctx.shutdown("captions turned off")

    def on_data_received(packet: rtc.DataPacket):
        nonlocal turning_off
        # Only the app's server sends this (a participant's packet has its sender).
        if packet.topic == STOP_TOPIC and packet.participant is None and not (turning_off or finishing):
            turning_off = asyncio.create_task(turn_off())
        elif packet.topic == LANGUAGE_TOPIC and packet.participant is not None and translator:
            translator.set_language(packet.participant.identity, packet.data)

    def on_participant_disconnected(participant: rtc.RemoteParticipant):
        if translator:
            translator.forget(participant.identity)
        if finishing is None and all(is_agent(p) for p in ctx.room.remote_participants.values()):
            finish("meeting_ended", post_in_chat=False).add_done_callback(lambda _: ctx.shutdown("everyone left"))

    async def cleanup():
        # The meeting ended (or the agent was removed) while captions were on.
        try:
            await finish("meeting_ended", post_in_chat=False)
        except Exception as err:
            logger.warning("could not wrap up the captions: %s", err)
        if translator:
            await translator.aclose()
        await engine.aclose()

    ctx.room.on("track_subscribed", start)
    ctx.room.on("track_unsubscribed", stop)
    ctx.room.on("participant_disconnected", on_participant_disconnected)
    ctx.room.on("data_received", on_data_received)
    ctx.add_shutdown_callback(cleanup)

    await ctx.connect(auto_subscribe=AutoSubscribe.AUDIO_ONLY)
    room_sid = await ctx.room.sid
    for participant in ctx.room.remote_participants.values():
        for publication in participant.track_publications.values():
            if publication.track:
                start(publication.track, publication, participant)
    # Browsers show captions as on from here (and that the meeting will be summarized).
    attributes = {CAPTIONS_ATTRIBUTE: settings.provider}
    if settings.summary:
        attributes[SUMMARY_ATTRIBUTE] = "on"
    # Browsers send their language from here, to have captions translated into it.
    if settings.translation:
        attributes[TRANSLATION_ATTRIBUTE] = "on"
    await ctx.room.local_participant.set_attributes(attributes)
    logger.info(
        "captions on in %s (%s, %s, language %s, summary %s, translation %s)",
        ctx.room.name,
        settings.provider,
        settings.model,
        settings.language,
        settings.llm_model if settings.summary else "off",
        settings.llm_model if settings.translation else "off",
    )


if __name__ == "__main__":
    cli.run_app(server)
