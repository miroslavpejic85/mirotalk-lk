# SPDX-License-Identifier: AGPL-3.0-only
"""Unit tests for the captions agent (main.py), with the LiveKit SDK stubbed out so they run without its packages.

Run from the repository root: python3 -m unittest discover -s agent
"""

import asyncio
import json
import os
import re
import sys
import types
import unittest
from pathlib import Path
from unittest import mock


def _install_stubs() -> types.ModuleType:
    livekit = types.ModuleType("livekit")
    livekit.rtc = mock.MagicMock()
    livekit.api = mock.MagicMock()
    agents = types.ModuleType("livekit.agents")
    for name in (
        "APIConnectOptions",
        "AgentServer",
        "AutoSubscribe",
        "JobContext",
        "JobProcess",
        "cli",
        "stt",
        "utils",
        "vad",
    ):
        setattr(agents, name, mock.MagicMock())
    plugins = types.ModuleType("livekit.plugins")
    for name in ("silero", "openai", "deepgram"):
        setattr(plugins, name, mock.MagicMock())
    dotenv = types.ModuleType("dotenv")
    dotenv.load_dotenv = lambda *args, **kwargs: None
    sys.modules.update(
        {
            "livekit": livekit,
            "livekit.rtc": livekit.rtc,
            "livekit.api": livekit.api,
            "livekit.agents": agents,
            "livekit.plugins": plugins,
            "dotenv": dotenv,
        }
    )
    return plugins


plugins = _install_stubs()
sys.path.insert(0, str(Path(__file__).resolve().parent))
import main  # noqa: E402

SHARED_CONSTANTS = Path(__file__).resolve().parent.parent / "shared" / "constants.ts"


def published(room) -> dict:
    payload = room.local_participant.publish_data.await_args
    return {"data": json.loads(payload.args[0]), **payload.kwargs}


class CaptionsTest(unittest.TestCase):
    def setUp(self):
        self.room = mock.MagicMock()
        self.room.local_participant.publish_data = mock.AsyncMock()
        self.captions = main.Captions(self.room, "alice-1234")

    def test_sends_one_line_of_text_on_the_caption_topic(self):
        asyncio.run(self.captions.send("seg1", "  hello \n  world  ", final=True))
        self.assertEqual(
            published(self.room),
            {
                "data": {"identity": "alice-1234", "id": "seg1", "text": "hello world", "final": True},
                "reliable": True,
                "topic": main.CAPTION_TOPIC,
            },
        )

    def test_keeps_the_end_of_long_lines_and_skips_empty_ones(self):
        asyncio.run(self.captions.send("seg1", "   ", final=False))
        self.room.local_participant.publish_data.assert_not_awaited()
        asyncio.run(self.captions.send("seg1", "a" * 10 + "b" * main.TEXT_MAX, final=False))
        self.assertEqual(published(self.room)["data"]["text"], "b" * main.TEXT_MAX)

    def test_a_room_that_is_closing_does_not_stop_captioning(self):
        self.room.local_participant.publish_data.side_effect = RuntimeError("closed")
        asyncio.run(self.captions.send("seg1", "hi", final=True))


class CreateSttTest(unittest.TestCase):
    def create(self, provider, language="en", **overrides):
        plugins.openai.reset_mock()
        plugins.deepgram.reset_mock()
        main.create_stt(
            main.Settings(provider=provider, model=main.DEFAULT_MODELS[provider], language=language, **overrides)
        )

    def test_whisper_uses_the_bundled_server_unless_another_is_set(self):
        self.create("whisper")
        kwargs = plugins.openai.STT.call_args.kwargs
        self.assertEqual(kwargs["base_url"], "http://whisper:8000/v1")
        self.assertEqual(kwargs["api_key"], "not-needed")
        self.assertFalse(kwargs["use_realtime"])
        self.assertEqual(kwargs["language"], "en")

        self.create("whisper", "auto", base_url="https://api.groq.com/openai/v1", api_key="gsk_1")
        kwargs = plugins.openai.STT.call_args.kwargs
        self.assertEqual(kwargs["base_url"], "https://api.groq.com/openai/v1")
        self.assertEqual(kwargs["api_key"], "gsk_1")
        self.assertTrue(kwargs["detect_language"])
        self.assertNotIn("language", kwargs)

    def test_openai_streams_with_the_api_key(self):
        self.create("openai", api_key="sk-1")
        kwargs = plugins.openai.STT.call_args.kwargs
        self.assertTrue(kwargs["use_realtime"])
        self.assertEqual(kwargs["api_key"], "sk-1")
        self.assertNotIn("base_url", kwargs)

    def test_deepgram_detects_the_language_with_multi(self):
        self.create("deepgram", "auto", api_key="dg-1")
        kwargs = plugins.deepgram.STT.call_args.kwargs
        self.assertEqual(kwargs["language"], "multi")
        self.assertEqual(kwargs["api_key"], "dg-1")
        plugins.openai.STT.assert_not_called()


class SettingsTest(unittest.TestCase):
    def load(self, **env):
        with mock.patch.dict(os.environ, env, clear=True):
            return main.Settings.from_env()

    def test_defaults_to_the_bundled_whisper_server(self):
        settings = self.load()
        self.assertEqual(settings.provider, "whisper")
        self.assertEqual(settings.model, main.DEFAULT_MODELS["whisper"])
        self.assertEqual(settings.whisper_url, "http://whisper:8000/v1")
        self.assertEqual(settings.idle_processes, 1)
        self.assertFalse(settings.auto_language)

    def test_the_model_defaults_to_the_one_for_the_chosen_provider(self):
        settings = self.load(STT_PROVIDER=" Deepgram ", STT_LANGUAGE="auto", WHISPER_URL="http://stt:9000/v1")
        self.assertEqual(settings.provider, "deepgram")
        self.assertEqual(settings.model, "nova-3")
        self.assertTrue(settings.auto_language)
        self.assertEqual(settings.whisper_url, "http://stt:9000/v1")

    def test_stops_on_an_unknown_provider(self):
        with self.assertRaises(SystemExit) as raised:
            self.load(STT_PROVIDER="azure")
        self.assertIn("'azure'", str(raised.exception))


def frame(seconds=0.1):
    return types.SimpleNamespace(samples_per_channel=int(seconds * 16000), sample_rate=16000)


class UtteranceSegmenterTest(unittest.TestCase):
    def segmenter(self, **options):
        ids = iter(f"seg{n}" for n in range(1, 100))
        return main.UtteranceSegmenter(new_id=lambda: next(ids), **options)

    def test_keeps_the_audio_from_just_before_speech_started(self):
        segmenter = self.segmenter(interim_s=0, preroll_s=0.25)
        before = [frame() for _ in range(5)]
        for f in before:
            self.assertIsNone(segmenter.push(f))
        segmenter.start_speech()
        spoken = frame()
        segmenter.push(spoken)
        utterance = segmenter.end_speech()
        self.assertEqual(utterance.segment, "seg1")
        self.assertTrue(utterance.final)
        self.assertEqual(utterance.frames, [*before[-2:], spoken])
        self.assertIsNone(segmenter.end_speech())

    def test_sends_the_line_so_far_every_interim_unless_a_request_is_running(self):
        segmenter = self.segmenter(interim_s=0.3, preroll_s=0)
        segmenter.start_speech()
        results = [segmenter.push(frame()) for _ in range(3)]
        self.assertEqual(results[:2], [None, None])
        self.assertEqual((results[2].segment, results[2].final, len(results[2].frames)), ("seg1", False, 3))
        for _ in range(3):
            self.assertIsNone(segmenter.push(frame(), can_interim=False))
        self.assertEqual(len(segmenter.push(frame()).frames), 7)

    def test_a_long_utterance_is_finished_and_a_new_line_starts(self):
        segmenter = self.segmenter(interim_s=0, max_s=0.5, preroll_s=0)
        segmenter.start_speech()
        results = [segmenter.push(frame()) for _ in range(6)]
        finished = [r for r in results if r]
        self.assertEqual([(r.segment, r.final, len(r.frames)) for r in finished], [("seg1", True, 5)])
        self.assertEqual(segmenter.end_speech().segment, "seg2")

    def test_nothing_is_sent_when_nothing_was_said(self):
        segmenter = self.segmenter(interim_s=0)
        segmenter.start_speech()
        self.assertIsNone(segmenter.end_speech())


class EnvNumberTest(unittest.TestCase):
    def read(self, value, **limits):
        with mock.patch.dict(os.environ, {"X_SETTING": value} if value is not None else {}, clear=True):
            return main.env_number("X_SETTING", 2, **limits)

    def test_reads_numbers_in_range_with_a_default(self):
        self.assertEqual(self.read(None, minimum=0, maximum=8), 2)
        self.assertEqual(self.read(" 0.5 ", minimum=0, maximum=8), 0.5)
        self.assertEqual(self.read("3", minimum=0, maximum=64, integer=True), 3)

    def test_stops_with_a_clear_message_on_bad_values(self):
        for value, limits in [
            ("abc", {}),
            ("-1", {}),
            ("9", {}),
            ("1.5", {"integer": True}),
        ]:
            with self.subTest(value=value), self.assertRaises(SystemExit) as raised:
                self.read(value, minimum=0, maximum=8, **limits)
            self.assertIn("X_SETTING must be", str(raised.exception))
            self.assertIn(repr(value), str(raised.exception))


class SharedConstantsTest(unittest.TestCase):
    """The browser finds captions by this attribute and topic (shared/constants.ts)."""

    def test_names_match_the_app(self):
        source = SHARED_CONSTANTS.read_text(encoding="utf-8")

        def constant(name):
            return re.search(rf"export const {name} = '([^']+)'", source).group(1)

        self.assertEqual(main.CAPTIONS_ATTRIBUTE, constant("CAPTIONS_ATTRIBUTE"))
        self.assertEqual(main.CAPTION_TOPIC, constant("CAPTION_TOPIC"))
        self.assertEqual(main.SUMMARY_ATTRIBUTE, constant("SUMMARY_ATTRIBUTE"))
        self.assertEqual(main.STOP_TOPIC, constant("CAPTIONS_STOP_TOPIC"))
        self.assertEqual(main.CHAT_TOPIC, constant("CHAT_TOPIC"))
        self.assertEqual(main.TRANSLATION_ATTRIBUTE, constant("TRANSLATION_ATTRIBUTE"))
        self.assertEqual(main.LANGUAGE_TOPIC, constant("CAPTIONS_LANGUAGE_TOPIC"))


def speaker(name):
    participant = mock.MagicMock()
    participant.name = name
    return participant


def transcript_of(*texts, name="Ana"):
    transcript = main.Transcript(started_at=1767225600.0)
    for i, text in enumerate(texts):
        transcript.add(f"{name.lower()}-1", name, text, at=1767225600.0 + 60 * (i + 1))
    return transcript


LONG_ENOUGH = " ".join(["word"] * main.SUMMARY_MIN_WORDS)


class TranscriptTest(unittest.TestCase):
    def test_finished_lines_are_kept_with_the_speakers_name(self):
        room = mock.MagicMock()
        room.local_participant.publish_data = mock.AsyncMock()
        room.remote_participants = {"ana-1": speaker("Ana")}
        transcript = main.Transcript()
        captions = main.Captions(room, "ana-1", transcript)
        asyncio.run(captions.send("s1", "hello", final=False))
        asyncio.run(captions.send("s1", "hello  there", final=True))
        self.assertEqual(
            [(line.identity, line.name, line.text) for line in transcript.lines], [("ana-1", "Ana", "hello there")]
        )

    def test_stops_growing_at_the_limit_the_app_accepts(self):
        transcript = main.Transcript(max_lines=2)
        for text in ("one", "two", "three"):
            transcript.add("ana-1", "", text)
        self.assertEqual([(line.name, line.text) for line in transcript.lines], [("ana-1", "one"), ("ana-1", "two")])

    def test_a_long_transcript_keeps_its_start_and_end_for_the_llm(self):
        transcript = transcript_of("a" * 100, "b" * 100, "c" * 100)
        self.assertEqual(transcript.text(1000).count("\n"), 2)
        shortened = transcript.text(100)
        self.assertTrue(shortened.startswith("Ana: aaa"))
        self.assertTrue(shortened.endswith("ccc"))
        self.assertIn("[...]", shortened)

    def test_the_report_is_what_the_app_expects(self):
        report = transcript_of("hello").report("team-sync", "RM_1", "captions_off", "x" * (main.SUMMARY_MAX + 5))
        self.assertEqual(report["room"], "team-sync")
        self.assertEqual(report["reason"], "captions_off")
        self.assertEqual(report["startedAt"], "2026-01-01T00:00:00Z")
        self.assertEqual(
            report["lines"], [{"identity": "ana-1", "name": "Ana", "text": "hello", "at": "2026-01-01T00:01:00Z"}]
        )
        self.assertEqual(len(report["summary"]), main.SUMMARY_MAX)
        self.assertIsNone(transcript_of("hello").report("r", "", "meeting_ended", None)["summary"])


def fake_llm(content="Summary.\nAction items:\n- Ana: send the notes", error=None):
    llm = mock.MagicMock()
    message = mock.MagicMock()
    message.content = content
    choice = mock.MagicMock()
    choice.message = message
    llm.chat.completions.create = mock.AsyncMock(
        side_effect=error, return_value=mock.MagicMock(choices=[choice]) if error is None else None
    )
    return llm


class SummarizeTest(unittest.TestCase):
    settings = main.Settings(summary=True, llm_model="llama3.1")

    def test_asks_the_llm_for_a_summary_of_the_transcript(self):
        llm = fake_llm()
        summary = asyncio.run(main.summarize(self.settings, transcript_of(LONG_ENOUGH), llm))
        self.assertEqual(summary, "Summary.\nAction items:\n- Ana: send the notes")
        kwargs = llm.chat.completions.create.await_args.kwargs
        self.assertEqual(kwargs["model"], "llama3.1")
        self.assertEqual(kwargs["messages"][1], {"role": "user", "content": f"Ana: {LONG_ENOUGH}"})

    def test_nothing_is_asked_when_off_or_too_little_was_said(self):
        llm = fake_llm()
        self.assertIsNone(asyncio.run(main.summarize(main.Settings(), transcript_of(LONG_ENOUGH), llm)))
        self.assertIsNone(asyncio.run(main.summarize(self.settings, transcript_of("hi there"), llm)))
        llm.chat.completions.create.assert_not_awaited()

    def test_keeps_the_answer_after_a_reasoning_models_thinking_and_within_a_chat_message(self):
        llm = fake_llm("<think>let me see</think>\n" + "s" * (main.CHAT_MAX + 10))
        summary = asyncio.run(main.summarize(self.settings, transcript_of(LONG_ENOUGH), llm))
        self.assertEqual(summary, "s" * main.CHAT_MAX)

    def test_a_failing_llm_gives_no_summary(self):
        llm = fake_llm(error=RuntimeError("connection refused"))
        with self.assertLogs("mirotalk-lk-captions", "WARNING"):
            self.assertIsNone(asyncio.run(main.summarize(self.settings, transcript_of(LONG_ENOUGH), llm)))


class JobOptionsTest(unittest.TestCase):
    def test_reads_the_apps_metadata(self):
        self.assertTrue(main.JobOptions.from_metadata('{"transcriptWebhook": true}').transcript_webhook)
        for metadata in ("", None, "not json", "[]", '{"transcriptWebhook": "yes"}'):
            self.assertFalse(main.JobOptions.from_metadata(metadata).transcript_webhook)


class WrapUpTest(unittest.TestCase):
    def setUp(self):
        self.room = mock.MagicMock()
        self.room.name = "team-sync"
        self.room.local_participant.send_text = mock.AsyncMock()
        patches = [
            mock.patch.object(main, "CHAT_LINGER_S", 0),
            mock.patch.object(main, "summarize", mock.AsyncMock(return_value="The summary")),
            mock.patch.object(main, "report_transcript", mock.AsyncMock()),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def wrap_up(self, *, post_in_chat, webhook, app_url="http://app:3030"):
        settings = main.Settings(summary=True, app_url=app_url)
        options = main.JobOptions(transcript_webhook=webhook)
        reason = "captions_off" if post_in_chat else "meeting_ended"
        asyncio.run(
            main.wrap_up(
                self.room, settings, options, transcript_of(LONG_ENOUGH), reason=reason, post_in_chat=post_in_chat
            )
        )

    def test_captions_turned_off_post_the_summary_in_the_chat(self):
        self.wrap_up(post_in_chat=True, webhook=False)
        self.room.local_participant.send_text.assert_awaited_once_with("The summary", topic=main.CHAT_TOPIC)
        main.report_transcript.assert_not_awaited()

    def test_the_transcript_and_summary_go_to_the_app_when_it_asks_for_them(self):
        self.wrap_up(post_in_chat=False, webhook=True)
        self.room.local_participant.send_text.assert_not_awaited()
        report = main.report_transcript.await_args.args[1]
        self.assertEqual(
            (report["room"], report["reason"], report["summary"]), ("team-sync", "meeting_ended", "The summary")
        )

    def test_a_meeting_that_ended_without_the_webhook_is_not_summarized(self):
        self.wrap_up(post_in_chat=False, webhook=True, app_url="")
        main.summarize.assert_not_awaited()
        main.report_transcript.assert_not_awaited()


class SignedHeadersTest(unittest.TestCase):
    def test_the_token_carries_the_bodys_hash(self):
        token = main.api.AccessToken.return_value.with_ttl.return_value
        token.with_sha256.return_value.to_jwt.return_value = "jwt"
        headers = main.signed_headers(b"{}")
        token.with_sha256.assert_called_with("RBNvo1WzZ4oRRq0W9+hknpT7T8If536DEMBg9hyq/4o=")
        self.assertEqual(headers, {"Content-Type": "application/webhook+json", "Authorization": "jwt"})


class SummarySettingsTest(unittest.TestCase):
    def test_the_summary_is_off_unless_enabled(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertFalse(main.Settings.from_env().summary)
        env = {"SUMMARY_ENABLED": "true", "LLM_MODEL": "llama3.1", "APP_URL": "http://app:3030/"}
        with mock.patch.dict(os.environ, env, clear=True):
            settings = main.Settings.from_env()
        self.assertEqual(
            (settings.summary, settings.llm_model, settings.app_url), (True, "llama3.1", "http://app:3030")
        )
        with mock.patch.dict(os.environ, {"SUMMARY_ENABLED": "yes"}, clear=True), self.assertRaises(SystemExit):
            main.Settings.from_env()


class TranslatorTest(unittest.TestCase):
    settings = main.Settings(translation=True, llm_model="llama3.1")

    def setUp(self):
        self.room = mock.MagicMock()
        self.room.local_participant.publish_data = mock.AsyncMock()

    def translator(self, llm=None, spoken="en"):
        translator = main.Translator(self.room, self.settings, spoken=spoken, llm=llm or fake_llm("Hallo zusammen"))
        for identity, language in (("ana-1", "en"), ("ben-1", "de"), ("eva-1", "de"), ("rui-1", "pt-BR")):
            translator.set_language(identity, json.dumps({"language": language}).encode())
        return translator

    def test_learns_each_persons_language_and_ignores_anything_else(self):
        translator = self.translator()
        for payload in (b"not json", b"[]", b'{"language": 3}', b'{"language": "de; drop"}'):
            translator.set_language("ana-1", payload)
        translator.forget("eva-1")
        self.assertEqual(translator.languages, {"ana-1": "en", "ben-1": "de", "rui-1": "pt-BR"})

    def test_only_people_reading_another_language_than_the_one_spoken_need_a_translation(self):
        translator = self.translator()
        self.assertEqual(translator.readers(), {"de": ["ben-1", "eva-1"], "pt-BR": ["rui-1"]})
        self.assertEqual(translator.readers("pt"), {"en": ["ana-1"], "de": ["ben-1", "eva-1"]})
        self.assertEqual(len(self.translator(spoken="").readers()), 3)

    def test_each_language_is_translated_once_and_sent_only_to_its_readers(self):
        llm = fake_llm("<think>hmm</think> Hallo   zusammen")

        async def run():
            translator = self.translator(llm)
            translator.translate("ana-1", "s1", "Hello everyone", "")
            await asyncio.gather(*translator._running)
            await translator.aclose()

        asyncio.run(run())
        self.assertEqual(llm.chat.completions.create.await_count, 2)
        sent = {
            tuple(call.kwargs["destination_identities"]): (call.kwargs["topic"], json.loads(call.args[0]))
            for call in self.room.local_participant.publish_data.await_args_list
        }
        self.assertEqual(set(sent), {("ben-1", "eva-1"), ("rui-1",)})
        self.assertEqual(
            sent[("ben-1", "eva-1")],
            (
                main.CAPTION_TOPIC,
                {"identity": "ana-1", "id": "s1", "text": "Hallo zusammen", "final": True, "language": "de"},
            ),
        )
        self.assertEqual(sent[("rui-1",)][1]["language"], "pt-BR")

    def test_a_failing_llm_sends_nothing(self):
        async def run():
            translator = self.translator(fake_llm(error=RuntimeError("timeout")))
            with self.assertLogs("mirotalk-lk-captions", "WARNING"):
                translator.translate("ana-1", "s1", "Hello", "")
                await asyncio.gather(*translator._running)
            await translator.aclose()

        asyncio.run(run())
        self.room.local_participant.publish_data.assert_not_awaited()

    def test_captions_hand_finished_lines_to_the_translator_with_the_language_heard(self):
        translator = mock.MagicMock()
        captions = main.Captions(self.room, "ana-1", translator=translator)
        asyncio.run(captions.send("s1", "Hola", final=False, language="es"))
        translator.translate.assert_not_called()
        asyncio.run(captions.send("s1", "Hola a todos", final=True, language="es"))
        translator.translate.assert_called_once_with("ana-1", "s1", "Hola a todos", "es")

    def test_the_language_heard_is_kept_only_when_it_is_a_language_tag(self):
        self.assertEqual(main.heard_language(types.SimpleNamespace(language="es")), "es")
        self.assertEqual(main.heard_language(types.SimpleNamespace(language="english")), "")
        self.assertEqual(main.heard_language(types.SimpleNamespace()), "")

    def test_translation_is_off_unless_enabled(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertFalse(main.Settings.from_env().translation)
        with mock.patch.dict(os.environ, {"TRANSLATION_ENABLED": "true", "TRANSLATION_TIMEOUT_S": "5"}, clear=True):
            settings = main.Settings.from_env()
        self.assertEqual((settings.translation, settings.translation_timeout_s), (True, 5))


if __name__ == "__main__":
    unittest.main()
