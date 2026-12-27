"""Inkling 2 on Tinker. Replace the image placeholders with lossless PNGs."""

import asyncio
import contextlib
import io

from PIL import Image

import session
from backends import Delta
from backends.rgb import RGBFrames

MODEL = "thinkingmachines/Inkling-2-Small"
retry_warmup = False


class Frames(RGBFrames):
    """One marker and one image token for each 40 × 40 patch."""

    model = "inkling"

    def __init__(self, engine):
        super().__init__(engine)
        self.tokenizer = engine.tokenizer
        self.mark = self.tokenizer.convert_tokens_to_ids("<|content_image|>")
        self.pad = self.tokenizer.convert_tokens_to_ids("<|unused_200054|>")
        self.templates = {}

    def tokens(self, w, h):
        if (w, h) not in self.templates:
            self.templates[w, h] = [self.mark] + [self.pad] * (-(-w // 40) * -(-h // 40))
        return self.templates[w, h]

    def images(self, ids, at):
        """Yield each image's offset, patch count and frame."""
        for offset, f in sorted(at, key=lambda pair: pair[0]):
            tokens = self.tokens(f.w, f.h)
            if ids[offset : offset + len(tokens)] != tokens:
                raise ValueError("image tokens not where expected")
            yield offset, len(tokens) - 1, f


class Engine:
    def __init__(self, model_dir):
        import tinker
        from transformers import AutoTokenizer

        self.tinker = tinker
        self.tokenizer = AutoTokenizer.from_pretrained(model_dir)
        self.sc = tinker.ServiceClient().create_sampling_client(base_model=MODEL)


@contextlib.asynccontextmanager
async def client(argv):
    yield Engine(argv[0])


def bind(engine, options, previous=None):
    return Session, Frames(engine)


async def warm(engine, frames, sizes, options, quiet):
    for w, h in sizes:
        frames.tokens(w, h)


def png(f):
    buf = io.BytesIO()
    Image.frombytes("RGB", (f.w, f.h), bytes(f.raw)).save(buf, "PNG", compress_level=1)
    return buf.getvalue()


class Session(session.Session):
    warm = staticmethod(warm)

    def __init__(self, *args):
        self.pngs = {}
        super().__init__(*args)

    async def _request(self, ids, at, max_tokens):
        engine = self.engine
        tk = engine.tinker
        for _, f in at:
            if f.ident not in self.pngs:
                self.pngs[f.ident] = png(f)
            f.sent = True
        if max_tokens <= 1:
            return  # Tinker has no local prefix cache to prime.
        self.nreq += 1
        chunks, k = [], 0
        for offset, count, f in self.frames.images(ids, at):
            chunks.append(tk.types.EncodedTextChunk(tokens=list(ids[k : offset + 1])))
            chunks.append(tk.types.ImageChunk(data=self.pngs[f.ident], format="png", expected_tokens=count))
            k = offset + 1 + count
        chunks.append(tk.types.EncodedTextChunk(tokens=list(ids[k:])))
        sp = tk.types.SamplingParams(
            max_tokens=max_tokens,
            temperature=self.sample.get("temperature", 0.6),
            top_p=self.sample.get("top_p", 0.95),
            stop=[self.ctx.end],
        )
        result = await asyncio.to_thread(
            lambda: engine.sc.sample(tk.ModelInput(chunks=chunks), 1, sp).result()
        )
        tokens = list(result.sequences[0].tokens)
        yield Delta(self.ctx.tok.decode(tokens, skip_special_tokens=False), tokens, True)
