from pathlib import Path
import sys, types, torch
sys.path.insert(0, str(Path(__file__).resolve().parent))
torch.set_num_threads(4); torch.manual_seed(0)
import train_mtp as T
from transformers.models.qwen3_5.configuration_qwen3_5 import Qwen3_5TextConfig
from transformers.models.qwen3_5.modeling_qwen3_5 import Qwen3_5DecoderLayer, Qwen3_5TextRotaryEmbedding
c = Qwen3_5TextConfig(hidden_size=64, intermediate_size=128, num_attention_heads=4, num_key_value_heads=2, head_dim=16, num_hidden_layers=1, layer_types=["full_attention"], vocab_size=100)
c._attn_implementation = "eager"
H = T.Head(c); [torch.nn.init.normal_(p, std=0.3) for p in H.parameters()]
R = Qwen3_5DecoderLayer(c, 0); print(R.load_state_dict({k[9:]: v for k, v in H.state_dict().items() if k.startswith("layers.0.")}, strict=True))
rot = Qwen3_5TextRotaryEmbedding(c)
L, K = 40, 5; h, emb = torch.randn(L, 64), torch.randn(L, 64)
pos = torch.arange(L).view(1, 1, -1).expand(3, 1, -1).clone(); pos[1, 0, 5:] += 3; pos[2, 0, 9:] += 7
cos, sin = (t[0] for t in rot(h[None], pos)); A = torch.tensor([7, 19, 30])
with torch.no_grad():
    outs = H(h, torch.cat([emb[1:], emb[-1:]]), cos, sin, A, K, lambda k: emb[A + k], None); err = 0
    for j, P in enumerate(A.tolist()):          # reference: the layer re-run on [prefix .. P, chain] for every draft step
        seq = H.mix(h[:P + 1], emb[1:P + 2])
        for k in range(1, K + 1):
            n = seq.shape[0]; m = torch.full((n, n), float("-inf")).triu(1)[None, None]
            y = H.norm(R(seq[None], position_embeddings=(cos[None, :n], sin[None, :n]), attention_mask=m))[0, -1] if not isinstance(R(seq[None], position_embeddings=(cos[None, :n], sin[None, :n]), attention_mask=m), tuple) else None
            err = max(err, (y - outs[k - 1][j]).abs().max().item() / y.abs().max().item())
            seq = torch.cat([seq, H.mix(y[None], emb[P + k + 1][None])])
print("largest relative difference from the reference over 3 anchors x 5 draft steps:", err)
