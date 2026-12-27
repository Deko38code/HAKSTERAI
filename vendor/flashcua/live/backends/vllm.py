"""Patched vLLM engine, image templates and streamed generation for Live."""

import dataclasses

import models
import session
from session import now
from . import Delta

retry_warmup = True


def client(argv):
    from vllm.engine.arg_utils import AsyncEngineArgs
    from vllm.entrypoints.launchers.api_server.entry import build_async_engine_client_from_engine_args
    from vllm.utils.argparse_utils import FlexibleArgumentParser

    args = AsyncEngineArgs.add_cli_args(FlexibleArgumentParser()).parse_args(argv)
    return build_async_engine_client_from_engine_args(AsyncEngineArgs.from_cli_args(args))


def bind(engine, options, previous=None):
    """Keep the warmed templates while switching session code or chat mode."""
    frames = Frames(engine, previous)
    if frames.model == "deepseek" and options.get("compact"):
        from deepseek import live_session

        frames.deepseek_patches = live_session.ds_patches
        return live_session.Session, frames
    return Session, frames


class Frames:
    """Reuse processed image metadata at each resolution, replacing just the pixels."""

    def __init__(self, engine, previous=None):
        from vllm.multimodal.media import image as media

        self.engine = engine
        self.buffer = media._frame_buffer
        self.store = media._store_raw_frame
        self.delta = media._apply_frame_delta
        self.image = media._RawRGBImage.lazy
        self.tokenizer = engine.renderer.get_tokenizer()
        if previous is None:
            self.model = models.detect(self.tokenizer.get_vocab())
            self.items, self.geom = {}, {}
        else:
            self.model, self.items, self.geom = previous.model, previous.items, previous.geom
        self.raw = self.model in ("inkling", "deepseek")
        self.deepseek_patches = ds_patches
        if self.raw:
            import torch

            if torch.get_num_threads() > 4:
                torch.set_num_threads(4)

    def template(self, w, h):
        if (w, h) not in self.items:
            raw = self.buffer(w * h * 3)
            img = self.image(w, h, raw)
            if self.raw:
                marker = "<|content_image|>" if self.model == "inkling" else "<｜deepseek_image｜>"
                ids = [self.tokenizer.convert_tokens_to_ids(marker)]
            else:
                marker = (
                    "<|patch|>" if self.model == "glimmer" else "<|vision_start|><|image_pad|><|vision_end|>"
                )
                ids = self.tokenizer.encode(marker, add_special_tokens=False)
            out = self.engine.renderer._process_multimodal(
                ids, {"image": [img]}, {"image": [f"template-{w}x{h}"]}, None, skip_mm_cache=True
            )
            p = out["mm_placeholders"]["image"][0]
            item = out["mm_kwargs"]["image"][0]
            self.items[w, h] = item, list(out["prompt_token_ids"][p.offset : p.offset + p.length]), p
            if self.model == "deepseek":
                self.geom[w, h] = ds_geometry(
                    w, h, *item["vit_grid"].data.tolist(), item["patches"].data.dtype
                )
        return self.items[w, h]

    def tokens(self, w, h):
        return self.template(w, h)[1]

    @staticmethod
    def rgb(item):
        return item["pixel_values"].data.cpu().numpy().tobytes()

    def item(self, w, h, raw):
        import torch

        item, _, _ = self.template(w, h)
        if self.model == "inkling":
            key, pixels = "vision_pixels", self.patches(w, h, raw)
        elif self.model == "deepseek":
            key, pixels = "patches", self.deepseek_patches(raw, w, h, *self.geom[w, h])
        else:
            key = "pixel_values"
            pixels = torch.frombuffer(raw, dtype=torch.uint8).view(item[key].data.shape)
        return type(item)(
            {k: dataclasses.replace(v, data=pixels) if k == key else v for k, v in item.items()}
        )

    def patches(self, w, h, raw):
        """Return row-major 40×40 RGB patches in BF16, padded with -1 at the bottom and right."""
        import torch

        rows, cols = -(-h // 40), -(-w // 40)
        px = torch.frombuffer(raw, dtype=torch.uint8).view(h, w, 3)
        if rows * 40 != h or cols * 40 != w:
            u = torch.zeros((rows * 40, cols * 40, 3), dtype=torch.uint8)
            u[:h, :w] = px
            px = u
        out = (
            px.view(rows, 40, cols, 40, 3)
            .permute(0, 2, 1, 3, 4)
            .to(torch.bfloat16, memory_format=torch.contiguous_format)
        )
        if h % 40:
            out[rows - 1, :, h % 40 :] = -1
        if w % 40:
            out[:, cols - 1, :, w % 40 :] = -1
        return out.view(rows * cols, 40, 40, 3)


def ds_geometry(w, h, n_h, n_w, dtype):
    """Where DeepSeek V4.1's processor puts a w x h picture in its n_h x n_w patch grid: ImageOps.pad (scaled to fit, centered, gray 127 around)."""
    from PIL import Image, ImageOps

    gw, gh = n_w * 14, n_h * 14
    rw, rh = ImageOps.contain(Image.new("RGB", (w, h)), (gw, gh)).size
    return (
        gh,
        gw,
        rh,
        rw,
        (round((gh - rh) * 0.5) if rw == gw else 0),
        (round((gw - rw) * 0.5) if rw != gw else 0),
        dtype,
    )


def ds_patches(raw, w, h, gh, gw, rh, rw, oy, ox, dtype):
    """ViT patches [n, 3, 14, 14]. Live uses bilinear interpolation where
    the reference uses bicubic. tools/check_vllm.py compares both paths.
    """
    import torch

    px = torch.frombuffer(raw, dtype=torch.uint8).view(1, h, w, 3).permute(0, 3, 1, 2)
    r = (
        px
        if (rh, rw) == (h, w)
        else torch.nn.functional.interpolate(
            px, size=(rh, rw), mode="bilinear", align_corners=False, antialias=False
        )
    )
    out = torch.full((gh, gw, 3), 127, dtype=torch.uint8)
    out[oy : oy + rh, ox : ox + rw] = r[0].permute(1, 2, 0)
    out = out.view(gh // 14, 14, gw // 14, 14, 3).permute(0, 2, 4, 1, 3).reshape(-1, 3, 14, 14)
    return out if dtype == torch.uint8 else ((out.float() / 255 - 0.5) / 0.5).to(dtype)


async def deltas(stream):
    """Forward cancellation when an action finishes before decoding ends."""
    try:
        async for output in stream:
            token = output.outputs[0]
            yield Delta(
                token.text,
                token.token_ids,
                output.finished,
                finish_reason=getattr(token, "finish_reason", None),
                num_cached_tokens=getattr(output, "num_cached_tokens", None),
                prompt_tokens=getattr(output, "prompt_tokens", None),
                answer_tokens=getattr(output, "answer_tokens", None),
            )
    finally:
        await stream.aclose()


class Session(session.Session):
    keep_think_marker = False

    def _settings(self):
        super()._settings()
        # Only the Qwen action parser needs a potentially special </think> token.
        c = self.ctx
        self.keep_think_marker = (
            c.format == "qwen4" and c.effort != "off" and c.mark in getattr(c.tok, "all_special_tokens", ())
        )

    def _see(self):
        """Start Qwen vision encoding on the newest waiting frame."""
        if self.held is None:
            return
        f, raw = self.held
        self.held = None
        if "image_grid_thw" not in f.item:
            return
        from vllm import rt_frame_hints as hints

        grid = f.item["image_grid_thw"].data.view(-1).tolist()
        f.v = now()
        hints.preencode_sender(raw, (f.w, f.h), (grid[1], grid[2]), f.ident)

    def _request(self, ids, at, max_tokens, *, keep_special=False, keep_pixels=False):
        from vllm.inputs.engine import mm_input
        from vllm.multimodal.inputs import MultiModalKwargsItems
        from vllm.sampling_params import RequestOutputKind, SamplingParams

        self.nreq += 1
        keep_special = keep_special or self.frames.model == "inkling" or self.keep_think_marker
        sp = SamplingParams(
            **self.sample,
            logit_bias=self.never,
            max_tokens=max_tokens,
            output_kind=RequestOutputKind.DELTA,
            skip_special_tokens=not keep_special,
        )
        if at:
            items = [None if f.sent else f.item for _, f in at]
            placeholders = [
                dataclasses.replace(self.frames.template(f.w, f.h)[2], offset=offset) for offset, f in at
            ]
            prompt = mm_input(
                ids,
                MultiModalKwargsItems({"image": items}),
                {"image": [f.ident for _, f in at]},
                {"image": placeholders},
            )
        else:
            from vllm.inputs.engine import tokens_input

            prompt = tokens_input(ids)
        for _, f in at:
            if f.sent and not keep_pixels and not self.o.get("dump", True):
                f.item = None
            f.sent = True
        return deltas(self.engine.generate(prompt, sp, f"{self.name}-{self.nreq}"))
