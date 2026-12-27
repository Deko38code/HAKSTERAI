"""Serve Inkling through stock vLLM with the shared Live server."""

import asyncio
import sys
from pathlib import Path

sys.path[:0] = ["/tmp/live", str(Path(__file__).parent)]
import engine_vllm as backend
import server


if __name__ == "__main__":
    asyncio.run(server.main(Path(sys.argv[1]), sys.argv[2:], backend=backend, wait_for_go=False))
