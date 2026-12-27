"""Compare Live frame conversion with the pinned vLLM processors on CPU.

Use the server's Python environment. No checkpoints, requests or GPU required.
"""
import os
import sys
from pathlib import Path

os.environ["CUDA_VISIBLE_DEVICES"] = ""
os.environ["VLLM_NO_USAGE_STATS"] = "1"
os.environ["HF_HUB_OFFLINE"] = "1"
ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "live"), str(ROOT)]

import numpy as np
import torch
from PIL import Image
from vllm.models.deepseek_v41.common.mm_preprocess import image_token_types, load_image, num_image_tokens
from vllm.models.inkling2.processing import Inkling2ImageProcessor

from backends import vllm
from deepseek.live_session import ds_patches


def inkling():
    processor = Inkling2ImageProcessor()
    rng = np.random.default_rng(1)
    for w, h in [(1280, 736), (480, 280), (1920, 1088), (1600, 896), (401, 283)]:
        pixels = rng.integers(0, 256, (h, w, 3), np.uint8)
        reference = processor.preprocess([Image.fromarray(pixels)])["vision_pixels"]
        live = vllm.Frames.patches(None, w, h, bytearray(pixels.tobytes()))
        torch.testing.assert_close(live, reference, rtol=0, atol=0)
        print(f"Inkling {w}x{h}   {len(live)} patches, exact match")


def deepseek():
    def reference(image, normalized=False):
        return load_image(image, patch_size=14, downsample_ratio=3, max_n_token=1024,
                          min_pixels=295936, max_wh_ratio=None,
                          do_rescale=normalized, do_normalize=normalized)

    for w, h in [(1280, 736), (1600, 896), (714, 420), (1920, 1088), (801, 1231)]:
        # A constant field gives an exact test of every padding pixel. Ramps
        # in red and green also catch row/column swaps and coordinate shifts.
        for ramp in (False, True, "noise"):
            pixels = np.zeros((h, w, 3), dtype=np.uint8)
            if ramp == "noise":
                pixels = np.random.default_rng(51).integers(0, 256, pixels.shape, dtype=np.uint8)
            elif ramp:
                pixels[:, :, 0] = np.linspace(0, 255, w, dtype=np.uint8)
                pixels[:, :, 1] = np.linspace(0, 255, h, dtype=np.uint8)[:, None]
            image = Image.fromarray(pixels)
            expected, rows, cols, llm_h, llm_w = reference(image)
            geometry = vllm.ds_geometry(w, h, rows, cols, expected.dtype)
            raw = bytearray(pixels.tobytes())
            actual = ds_patches(raw, w, h, *geometry)
            torch.testing.assert_close(actual, expected, rtol=0, atol=0)
            if ramp in (False, "noise"):
                normalized, *_ = reference(image, normalized=True)
                patches = ds_patches(raw, w, h, *geometry[:-1], normalized.dtype)
                torch.testing.assert_close(patches, normalized, rtol=0, atol=0)
        difference = (actual.short() - expected.short()).abs().max().item()
        tokens = num_image_tokens(llm_h, llm_w)
        assert len(image_token_types(llm_h, llm_w)) == tokens
        assert tokens == {(1280, 736): 578, (1600, 896): 882, (714, 420): 182}.get((w, h), tokens)
        print(f"DeepSeek {w}x{h}   grid {cols}x{rows}, LLM {llm_w}x{llm_h}, {tokens} tokens, "
              f"padding exact, maximum noise difference {difference}/255")


def replay_pixels():
    """Measure the interpolation difference on actual benchmark screenshots."""
    images = Path(__file__).resolve().parents[1] / "ril/workload"
    for w, h in [(1280, 736), (1600, 896), (1920, 1088)]:
        diffs = []
        for name in sorted(images.glob("ep*/screen-0000.png")):
            with Image.open(name) as image:
                image = image.convert("RGB").resize((w, h))
            expected, rows, cols, _, _ = load_image(
                image, patch_size=14, downsample_ratio=3, max_n_token=1024,
                min_pixels=295936, max_wh_ratio=None, do_rescale=False, do_normalize=False)
            geometry = vllm.ds_geometry(w, h, rows, cols, expected.dtype)
            actual = ds_patches(bytearray(image.tobytes()), w, h, *geometry)
            delta = (actual.short() - expected.short()).abs()
            diffs.append((delta.long().sum().item(), delta.numel(), delta.max().item()))
        if not diffs:
            raise FileNotFoundError("Missing benchmark screenshots")
        mean = sum(n for n, _, _ in diffs) / sum(n for _, n, _ in diffs)
        print(f"DeepSeek {w}x{h}   {len(diffs)} benchmark images, "
              f"mean absolute channel error {mean:.4f}/255, max {max(d[2] for d in diffs)}/255")


if __name__ == "__main__":
    torch.set_num_threads(min(torch.get_num_threads(), 4))
    inkling()
    deepseek()
    replay_pixels()
