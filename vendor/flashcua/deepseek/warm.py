"""In the box: start the engine exactly as live/server.py does (AsyncEngineArgs from the same argv), so that FlashInfer's autotune and the other
run-time kernels are tuned and cached for the live server's own configuration, then exit.  python warm.py <args as JSON>"""
import asyncio, json, sys, time
async def main(argv):
    from vllm.engine.arg_utils import AsyncEngineArgs
    from vllm.entrypoints.launchers.api_server.entry import build_async_engine_client_from_engine_args
    from vllm.utils.argparse_utils import FlexibleArgumentParser
    args = AsyncEngineArgs.add_cli_args(FlexibleArgumentParser()).parse_args(argv); t = time.time()
    async with build_async_engine_client_from_engine_args(AsyncEngineArgs.from_cli_args(args)) as engine: print(f"engine up in {time.time() - t:.0f} s", flush=True)
asyncio.run(main(json.loads(sys.argv[1])))
