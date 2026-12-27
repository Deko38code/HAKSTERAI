"""Exercise the inference adapters without a model, server or desktop."""

import io
import subprocess
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "live"))
import backends
import models
import session
from backends import Delta, vllm
from test_live import Link, Tokenizer


class BackendTests(unittest.IsolatedAsyncioTestCase):
    def test_unknown_engine(self):
        with self.assertRaisesRegex(ValueError, "LIVE_ENGINE"):
            backends.load("typo")

    def test_ninfer_has_no_gpu_imports(self):
        # Other tests import torch, so check in a clean interpreter.
        subprocess.run(
            [
                sys.executable,
                "-I",
                "-B",
                "-c",
                """
import sys
sys.path.insert(0, sys.argv[1])
import backends, server
assert "aiohttp" not in sys.modules
backend = backends.load("ninfer")
server.reload_code(backend)
cls, frames = backend.bind(backend.Engine("", "qwen"), {})
assert frames.model == "qwen4"
assert issubclass(cls, sys.modules["session"].Session)
assert not {"torch", "vllm", "backends.vllm", "transformers"}.intersection(sys.modules)
""",
                str(ROOT / "live"),
            ],
            check=True,
        )

    def test_detect(self):
        self.assertEqual(models.detect({"<|image_pad|>"}), "qwen4")
        self.assertEqual(models.detect({"<|patch|>"}), "glimmer")
        self.assertEqual(models.detect({"<|content_image|>"}), "qwen4")
        self.assertEqual(models.detect({"<|content_image|>", "<|content_model_end_sampling|>"}), "inkling")
        self.assertEqual(models.detect({"<｜deepseek_image｜>"}), "deepseek")

    def test_compact_is_per_session(self):
        from deepseek import live_session

        image = SimpleNamespace(
            _frame_buffer=bytearray,
            _store_raw_frame=None,
            _apply_frame_delta=None,
            _RawRGBImage=SimpleNamespace(lazy=None),
        )
        tok = SimpleNamespace(get_vocab=lambda: {"<｜deepseek_image｜>"})
        engine = SimpleNamespace(renderer=SimpleNamespace(get_tokenizer=lambda: tok))
        with patch.dict(sys.modules, {"vllm.multimodal.media": SimpleNamespace(image=image)}):
            plain, first = vllm.bind(engine, {})
            first.items[32, 32] = object()
            native, second = vllm.bind(engine, {"compact": True}, first)
            again, third = vllm.bind(engine, {}, second)
        self.assertIs(plain, vllm.Session)
        self.assertIs(native, live_session.Session)
        self.assertIs(again, plain)
        self.assertIs(first.deepseek_patches, vllm.ds_patches)
        self.assertIs(second.deepseek_patches, live_session.ds_patches)
        self.assertIs(third.deepseek_patches, vllm.ds_patches)
        self.assertIs(first.items[32, 32], third.items[32, 32])

    async def test_early_close_reaches_engine(self):
        closed = []

        async def stream():
            try:
                part = SimpleNamespace(text="«noop!»", token_ids=[17])
                yield SimpleNamespace(outputs=[part], finished=False, num_cached_tokens=42)
                self.fail("read past a complete action")
            finally:
                closed.append(True)

        gen = vllm.deltas(stream())
        self.assertEqual(await anext(gen), Delta("«noop!»", [17], False, num_cached_tokens=42))
        await gen.aclose()
        self.assertEqual(closed, [True])

    async def test_inkling_image_requests(self):
        # Both launchers run as scripts in the same directory on Modal.
        with patch.object(sys, "path", [str(ROOT / "inkling/tinker"), *sys.path]):
            import engine
            import engine_vllm

        class InklingTokenizer(Tokenizer):
            def convert_tokens_to_ids(self, text):
                return 1009 if text == "<|content_image|>" else super().convert_tokens_to_ids(text)

            def decode(self, tokens, **options):
                return bytes(tokens).decode()

        data = bytearray([10, 80, 200]) * (41 * 17)
        f = session.Frame(1, 1000, 41, 17, 0, "img", (), 100, raw=data)
        ids = [3, 1009, 1010, 1010, 7]
        seen = []

        def sample(prompt, n, params):
            before, image, after = prompt.chunks
            self.assertEqual((before.tokens, after.tokens), ([3, 1009], [7]))
            self.assertEqual(image.expected_tokens, 2)
            seen.append(Image.open(io.BytesIO(image.data)).tobytes())
            return SimpleNamespace(result=lambda: SimpleNamespace(sequences=[SimpleNamespace(tokens=[65])]))

        async def generate(prompt, params, request_id):
            self.assertEqual(prompt["prompt_token_ids"], [3, 1009, 7])
            seen.append(prompt["multi_modal_data"]["image"][0].tobytes())
            yield SimpleNamespace(outputs=[SimpleNamespace(text="A", token_ids=[65])], finished=True)

        types = SimpleNamespace(
            EncodedTextChunk=SimpleNamespace,
            ImageChunk=SimpleNamespace,
            SamplingParams=SimpleNamespace,
            RequestOutputKind=SimpleNamespace(DELTA="delta"),
        )
        client = SimpleNamespace(
            tokenizer=InklingTokenizer(),
            llm=SimpleNamespace(generate=generate),
            sc=SimpleNamespace(sample=sample),
            tinker=SimpleNamespace(types=types, ModelInput=SimpleNamespace),
        )
        original = session.Session._request
        for backend in (engine, engine_vllm):
            with (
                self.subTest(backend=backend.__name__),
                patch.object(session.Session, "_receive", lambda s: None),
            ):
                cls, frames = backend.bind(client, {})
                s = cls(client, Link(), frames, {"dump": False})
                self.assertEqual(frames.tokens(41, 17), ids[1:4])
                with patch.dict(sys.modules, {"vllm.sampling_params": types}):
                    result = [part async for part in s._request(ids, [(1, f)], 12)]
                self.assertEqual(result, [Delta("A", [65], True)])
                self.assertIs(session.Session._request, original)
        self.assertEqual(seen, [data, data])
