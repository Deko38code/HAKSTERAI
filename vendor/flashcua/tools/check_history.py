"""Compare foreground requests with and without ahead-of-time shrinking.

Use the Live vLLM environment. The request builder, vLLM input types and
tensor serializer are real. The tokenizer, image content, cache and model
responses are deterministic fixtures. This does not time GPU prefill.
"""
import asyncio
import os
import sys
from array import array
from collections import Counter
from pathlib import Path
from types import SimpleNamespace

os.environ.update(CUDA_VISIBLE_DEVICES="", VLLM_NO_USAGE_STATS="1", HF_HUB_OFFLINE="1")
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tests"))

import torch
from vllm.multimodal.inputs import MultiModalKwargsItem, MultiModalKwargsItems, PlaceholderRange
from vllm.sampling_params import RequestOutputKind, SamplingParams
from vllm.v1.serial_utils import MsgpackDecoder, MsgpackEncoder

import test_live as fixtures


def frame(index, small=False):
    """Give each version a distinct payload so stale references are visible."""
    result = fixtures.frame(index, small)
    result.item = MultiModalKwargsItem.dummy(3)
    result.item["dummy"].data[:] = torch.tensor([index % 256, index // 256, int(small)], dtype=torch.uint8)
    return result


async def replay(model, turns, enabled):
    options = {} if model == "qwen4" else {"keep": [12, 32], "full_keep": 6}
    # Supply the small variant explicitly so a long session fits in CPU memory.
    s = fixtures.make_session(model, shrink_ahead=enabled, small=[], system="check", **options)
    s._ctrl(0, fixtures.wire.ctrl(utc_base_ms=1735689600000))
    del s._request  # Exercise Session._request, replacing only engine.generate below.
    template = s.frames.template

    def placeholders(w, h):
        item, ids, p = template(w, h)
        return item, ids, PlaceholderRange(offset=0, length=p.length)

    s.frames.template = placeholders
    encoder, decoder = MsgpackEncoder(), MsgpackDecoder(torch.Tensor)
    cache, request_ids, prompts, counts = {}, set(), [], Counter()

    async def generate(prompt, params, request_id):
        assert isinstance(params, SamplingParams) and params.output_kind is RequestOutputKind.DELTA
        assert params.skip_special_tokens == (model != "inkling")
        assert request_id not in request_ids
        request_ids.add(request_id)
        ids, refs = prompt["prompt_token_ids"], []
        if prompt["type"] == "multimodal":
            assert isinstance(prompt["mm_kwargs"], MultiModalKwargsItems)
            items = zip(prompt["mm_hashes"]["image"], prompt["mm_kwargs"]["image"],
                        prompt["mm_placeholders"]["image"], strict=True)
            end = 0
            for ident, item, p in items:
                assert p.offset >= end
                end = p.offset + p.length
                assert ids[p.offset:end] == [1000] * p.length
                if item is not None:
                    assert ident not in cache, f"duplicate image payload {ident}"
                    data = item["dummy"].data
                    cache[ident] = decoder.decode([bytearray(b) for b in encoder.encode(data)]).tolist()
                    counts["writes"] += 1
                else:
                    assert ident in cache, f"reference before image {ident}"
                    counts["references"] += 1
                index = int(ident.split("-")[0])
                assert cache[ident] == [index % 256, index // 256, int(ident.endswith("-s"))]
                refs.append((ident, p.offset, p.length))
        else:
            assert prompt["type"] == "token"
        if params.max_tokens == 1:
            counts["prefills"] += 1
        else:
            prompts.append((array("I", ids), refs))
        output = SimpleNamespace(text=s.response, token_ids=list(s.response.encode()))
        yield SimpleNamespace(num_cached_tokens=0, outputs=[output], finished=True)

    s.engine.generate = generate
    for i in range(turns):
        if i % 23 == 0:
            s._say(0, 0, f"test {i}")
        prefix = "thought" + s.ctx.mark if s.ctx.effort != "off" else ""
        s.response = prefix + ("" if s.ctx.lead else "«") + ("noop!" if i % 3 == 0 else "click!310,412") + "»"
        current = frame(i) if i % 17 or not i else None
        await s.turn(current)
        if current is not None:
            s.ctx.turns[-1].small = frame(i, True)
        s.gaps = [10, 20, 30] if i % 30 < 3 else [90, 100, 105]
        await s.shrink_ahead()
        await s.prepare()

    counts["shrunk"] = sum("shrunk" in record for record in s.log)
    counts["prepared"] = sum("prepared" in record for record in s.log)
    assert len(prompts) == turns
    assert bool(counts["shrunk"]) == (enabled and model != "deepseek")
    if model == "deepseek":
        assert all(len(refs) == 1 for _, refs in prompts)
    if model == "qwen4":
        assert counts["prepared"] and s.ctx.cut > 0
    print(model, "shrink_ahead", enabled, dict(counts))
    return prompts


async def main():
    # Qwen must reach its default history limit, including turns without a new frame.
    for model, turns in [("qwen4", 342), ("glimmer", 84), ("inkling", 84), ("deepseek", 84)]:
        baseline = await replay(model, turns, False)
        ahead = await replay(model, turns, True)
        for i, (a, b) in enumerate(zip(baseline, ahead, strict=True)):
            assert a[0] == b[0], f"{model} turn {i} token IDs differ"
            assert a[1] == b[1], f"{model} turn {i} image references or offsets differ"
        print(f"{model} matched {turns} foreground requests")


if __name__ == "__main__":
    if not __debug__:
        sys.exit("Run this check without Python optimization flags")
    asyncio.run(main())
