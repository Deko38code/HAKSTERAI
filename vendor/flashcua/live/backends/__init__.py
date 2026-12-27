"""Live inference backends. Import only the selected engine's adapter."""

from dataclasses import dataclass
from importlib import import_module


@dataclass(slots=True)
class Delta:
    """One increment of a single answer. History pieces can be IDs or deferred tokens."""

    text: str
    token_ids: list
    finished: bool
    finish_reason: str | None = None
    num_cached_tokens: int | None = None
    prompt_tokens: int | None = None
    answer_tokens: int | None = None


def load(name):
    """Each adapter provides client(argv) and bind(engine, options, previous)."""
    if name not in ("vllm", "ninfer"):
        raise ValueError(f"Unknown LIVE_ENGINE {name!r}. Choose vllm or ninfer.")
    return import_module(f"{__name__}.{name}")
