"""Inkling via stock vLLM. Its processor inserts the image padding."""

import contextlib
import json
import uuid

from PIL import Image

import engine as E
import session
from backends import vllm as adapter

retry_warmup = False


class Engine:
    def __init__(self, model_dir, llm):
        from transformers import AutoTokenizer

        self.tokenizer = AutoTokenizer.from_pretrained(model_dir)
        self.llm = llm


@contextlib.asynccontextmanager
async def client(argv):
    import vllm
    from vllm.engine.arg_utils import AsyncEngineArgs
    from vllm.v1.engine.async_llm import AsyncLLM

    print("vLLM", vllm.__version__, vllm.__file__, flush=True)
    model_dir, kwargs = argv
    kw = json.loads(kwargs)
    print("engine arguments", kw, flush=True)
    llm = AsyncLLM.from_engine_args(AsyncEngineArgs(model=model_dir, **kw))
    try:
        yield Engine(model_dir, llm)
    finally:
        llm.shutdown()


def bind(engine, options, previous=None):
    return Session, E.Frames(engine)


class Session(session.Session):
    warm = staticmethod(E.warm)

    def __init__(self, *args):
        self.pics = {}
        super().__init__(*args)

    def _request(self, ids, at, max_tokens):
        from vllm.sampling_params import RequestOutputKind, SamplingParams

        for _, f in at:
            if f.ident not in self.pics:
                self.pics[f.ident] = Image.frombytes("RGB", (f.w, f.h), bytes(f.raw))
            f.sent = True
        self.nreq += 1
        out, images, k = [], [], 0
        for offset, count, f in self.frames.images(ids, at):
            out.extend(ids[k : offset + 1])
            images.append(self.pics[f.ident])
            k = offset + 1 + count
        out.extend(ids[k:])
        sp = SamplingParams(
            **self.sample,
            max_tokens=max_tokens,
            output_kind=RequestOutputKind.DELTA,
            skip_special_tokens=False,
        )
        prompt = {"prompt_token_ids": out}
        if images:
            prompt["multi_modal_data"] = {"image": images}
        request_id = f"{self.name}-{self.nreq}-{uuid.uuid4().hex[:6]}"
        return adapter.deltas(self.engine.llm.generate(prompt, sp, request_id))
