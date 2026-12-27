"""Nemotron streaming with one output head per time window: a head writes a word between `lo` and `hi` s after its end (and not before it has heard 20 / 50 ms of it).
Encoder, prediction network and joint are shared; every head has its own projection of the encoder frames."""
import torch
from torch import nn
from transformers import NemotronAsrStreamingForRNNT
BL = 1024; LEADS = ((-0.25, -0.10), (-0.12, 0.0), (-0.04, 0.06), (0.10, 0.30))


class Net(nn.Module):
    def __init__(self, path="/v/nemotron-speech-streaming-en-0.6b", leads=LEADS):
        super().__init__(); self.m = NemotronAsrStreamingForRNNT.from_pretrained(path, dtype=torch.float32, attn_implementation="sdpa"); self.leads = leads
        self.heads = nn.ModuleList(nn.Linear(1024, 640) for _ in leads)
        for h in self.heads: h.load_state_dict(self.m.encoder_projector.state_dict())
        e = self.m.encoder; e.dropout = e.dropout_positions = e.layerdrop = 0.0
        for x in e.modules():
            if hasattr(x, "attention_dropout"): x.attention_dropout = 0.0
            if hasattr(x, "activation_dropout"): x.activation_dropout = 0.0

    def encode(self, mel, mask): return self.m.encoder(mel, attention_mask=mask, num_lookahead_tokens=0).last_hidden_state

    def predict(self, ids):  # [B, U] -> the prediction network after 0 .. U tokens, [B, U + 1, 640]
        d = self.m.decoder; y, _ = d.lstm(d.embedding(torch.cat([torch.full_like(ids[:, :1], BL), ids], 1))); return d.decoder_projector(y)

    def joint(self, e, g): return self.m.joint.head(torch.relu(e + g))


def load(path):
    """a fine-tuned checkpoint; '<file>@0.6': 0.6 of the way from the original weights to it"""
    path, _, mix = path.partition("@"); s = {k: v.float() for k, v in torch.load(path, map_location="cpu").items()}; n = sum(k.startswith("heads.") and k.endswith("weight") for k in s); net = Net(leads=LEADS if n == len(LEADS) else [(0, i / 1000) for i in range(n)])
    if mix: o = net.state_dict(); s = {k: torch.lerp(o[k].float(), v, float(mix)) for k, v in s.items()}
    net.load_state_dict(s); return net.eval().cuda()
