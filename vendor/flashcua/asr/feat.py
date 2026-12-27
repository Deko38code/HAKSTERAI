"""Log-mel features on the GPU, frame for frame those of the model's own extractor (its frame m: 25 ms around sample 160 m)."""
import torch
from transformers.audio_utils import mel_filter_bank
import numpy as np


class Mel:
    def __init__(self, dev="cuda"):
        self.fb = torch.from_numpy(np.ascontiguousarray(mel_filter_bank(257, 128, 0.0, 8000.0, 16000, norm="slaney", mel_scale="slaney", dtype=np.float32).T)).float().to(dev)
        self.win = torch.hann_window(400, periodic=False, device=dev); self.dev = dev

    def frames(self, x):
        """pre-emphasized [..., 400] windows -> [..., 128]"""
        s = torch.fft.rfft(torch.nn.functional.pad(x * self.win, (56, 56)), 512)
        return torch.log((s.real.square() + s.imag.square()) @ self.fb.T + 2.0 ** -24)

    def batch(self, wavs):
        """list of float arrays -> features [B, frames, 128] and mask, as the extractor with center=True"""
        n = torch.tensor([len(w) for w in wavs]); L = int(n.max()); x = torch.zeros(len(wavs), L)
        for i, w in enumerate(wavs): x[i, : len(w)] = torch.from_numpy(np.asarray(w))
        x = x.to(self.dev); n = n.to(self.dev); x = torch.cat([x[:, :1], x[:, 1:] - 0.97 * x[:, :-1]], 1); x = x.masked_fill(torch.arange(L, device=self.dev)[None] >= n[:, None], 0.0)
        f = torch.cat([self.frames(q.unfold(1, 400, 160)) for q in torch.nn.functional.pad(x, (200, 200)).split(64)]); m = torch.arange(f.shape[1], device=self.dev)[None] < (n // 160)[:, None]
        return f * m[..., None], m
