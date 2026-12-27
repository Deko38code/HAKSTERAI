"""q4/out/res_sweep.json -> q4/out/res_sweep.png: how encoder and prefill time grow with the screenshot, and what they add up to."""
from pathlib import Path
import json
import matplotlib; matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import FancyBboxPatch
O = f"{Path(__file__).resolve().parent}/out/"; D = json.load(open(O + "res_sweep.json"))
INK, INK2, GRID, AXIS, ENC, PRE = "#191919", "#666666", "#e7e7e7", "#c2c2c2", "#257de0", "#f47230"
plt.rcParams.update({"font.family": "sans-serif", "font.sans-serif": ["Inter", "Helvetica Neue", "Arial", "Liberation Sans", "DejaVu Sans"], "font.size": 11, "text.color": INK, "axes.labelcolor": INK2, "xtick.color": INK2, "ytick.color": INK2})
fig, (a, b) = plt.subplots(1, 2, figsize=(14.5, 6.4), dpi=150, gridspec_kw=dict(width_ratios=[1.15, 1], wspace=.16)); fig.subplots_adjust(left=.05, right=.985, top=.79, bottom=.13)
nice = lambda s: s.replace("x", "×")
for ax in (a, b):
    ax.set_axisbelow(True); ax.grid(axis="y", color=GRID, lw=1); ax.tick_params(length=0); [ax.spines[k].set_visible(False) for k in ("top", "right", "left")]; ax.spines["bottom"].set_color(AXIS)
x = [d["image_tokens"] for d in D]
for key, c, name in (("encoder_ms", ENC, "Vision encoder"), ("prefill_ms", PRE, "Prefill")):
    y = [d[key] for d in D]; a.plot(x, y, color=c, lw=2, solid_capstyle="round", solid_joinstyle="round", zorder=3); a.plot(x, y, "o", ms=8.5, color=c, mec="white", mew=2, zorder=4)
    a.annotate(name, (x[-1], y[-1]), xytext=(-12, 2), textcoords="offset points", ha="right", va="bottom", fontweight="bold"); a.annotate(f"{y[-1]:.0f} ms", (x[-1], y[-1]), xytext=(10, 0), textcoords="offset points", va="center")
i = next(k for k, d in enumerate(D) if d["size"] == "1920x1080"); a.axvline(x[i], color=INK2, lw=1.5, ls=(0, (6, 4)), zorder=1)
a.text(x[i] + 110, 143, f"1080p, today's setup\nencoder {D[i]['encoder_ms']:.0f} ms, prefill {D[i]['prefill_ms']:.0f} ms", va="top", color=INK, linespacing=1.5, bbox=dict(fc="white", ec="none", pad=2))
a.set_xlim(0, 9000); a.set_ylim(0, 180); a.set_yticks(range(0, 181, 30)); a.set_xticks([0, 2000, 4000, 6000, 8000], ["0", "2,000", "4,000", "6,000", "8,000"]); a.set_xlabel("image tokens (one per 32 × 32 pixels)"); a.set_title("Growth with the screenshot's size", loc="left", fontsize=12.5, fontweight="bold", pad=10)
for k, d in enumerate(D):
    e, p = d["encoder_ms"], d["prefill_ms"]; b.bar(k, p, .46, color=PRE, lw=0, zorder=3); b.bar(k, e, .46, p, color=ENC, lw=0, zorder=3); b.plot([k - .25, k + .25], [p, p], color='white', lw=2, zorder=4, solid_capstyle='butt'); b.text(k, p + e + 4, f"{p + e:.0f}", ha="center", va="bottom", fontweight="bold" if d["size"] == "1920x1080" else "normal")
b.set_xticks(range(len(D)), [nice(d["size"]).replace("×", "\n× ") for d in D], fontsize=10); b.set_ylim(0, 250); b.set_xlim(-.6, len(D) - .4); b.set_title("Both together, per screenshot", loc="left", fontsize=12.5, fontweight="bold", pad=10)
for ax in (a, b): ax.yaxis.set_major_formatter(lambda v, _, top=ax.get_yticks()[-1]: f"{v:.0f} ms" if v == top else f"{v:.0f}")
fig.legend([plt.Rectangle((0, 0), 1, 1, color=ENC), plt.Rectangle((0, 0), 1, 1, color=PRE)], ["Vision encoder", "Prefill (the image + ~165 text tokens)"], loc="upper left", bbox_to_anchor=(.043, .905), ncol=2, frameon=False, handlelength=.9, handleheight=.9, columnspacing=2)
fig.text(.05, .945, "Qwen4-35B-A3B on one B300: GPU time for one new screenshot", fontsize=16, fontweight="bold"); fig.text(.985, .945, "ms, median of 32 screenshots per size, two servers", fontsize=10.5, color=INK2, ha="right")
fig.savefig(O + "res_sweep.png", facecolor="white"); print(O + "res_sweep.png")
