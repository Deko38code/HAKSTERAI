"""Regression checks for source preparation and benchmark accounting."""
import concurrent.futures
import gzip
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from deepseek.trace import summarize
from tools import prepare


class SourceTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.build = self.root / "cache"
        self.source = self.root / "upstream"
        self.revision = "1" * 40
        self.name = "vllm/example.py"
        (self.source / "vllm").mkdir(parents=True)
        (self.source / self.name).write_bytes(b"old\n")
        (self.root / "base").write_text(self.revision + "\n")
        (self.root / "change.patch").write_text(
            "diff --git a/vllm/example.py b/vllm/example.py\n"
            "--- a/vllm/example.py\n+++ b/vllm/example.py\n"
            "@@ -1 +1 @@\n-old\n+new\n")
        profile = dict(base="base", patches=["change.patch"], revision="example",
                       base_sha256=prepare.digest({self.name: b"old\n"}),
                       sha256=prepare.digest({self.name: b"new\n"}))
        for ctx in (
            patch.object(prepare, "ROOT", self.root),
            patch.dict(prepare.PROFILES, example=profile),
            patch.dict(os.environ, UFV_BUILD_DIR=str(self.build),
                       VLLM_SOURCE=str(self.source), UFV_OFFLINE="1"),
            patch.object(prepare, "download", side_effect=AssertionError("network access")),
        ):
            ctx.start()
            self.addCleanup(ctx.stop)

    def test_offline_build_and_integrity(self):
        tree = prepare.overlay("example")
        self.assertEqual(prepare.read_tree(tree), {self.name: b"new\n"})
        self.assertEqual((self.source / self.name).read_bytes(), b"old\n")
        (self.source / self.name).unlink()
        self.assertEqual(prepare.overlay("example"), tree)
        (tree / self.name).write_bytes(b"stale\n")
        with self.assertRaisesRegex(ValueError, "Changed overlay cache"):
            prepare.overlay("example")

    def test_profile_layer_does_not_mutate_shared_build(self):
        base = prepare.overlay("example")
        (self.root / "extra.patch").write_text(
            "diff --git a/vllm/extra.py b/vllm/extra.py\n"
            "new file mode 100644\n--- /dev/null\n+++ b/vllm/extra.py\n"
            "@@ -0,0 +1 @@\n+extra\n")
        extra = {"vllm/extra.py": b"extra\n"}
        shared = {self.name: b"new\n"}
        for include_all, expected in ((True, {**shared, **extra}), (False, extra)):
            profile = dict(prepare.PROFILES["example"], patches=["change.patch", "extra.patch"],
                           include_all=include_all, sha256=prepare.digest(expected))
            with patch.dict(prepare.PROFILES, layered=profile):
                self.assertEqual(prepare.read_tree(prepare.overlay("layered")), expected)
            self.assertEqual(prepare.read_tree(base), shared)

    def test_wrong_source_and_wrong_patch(self):
        (self.source / self.name).write_bytes(b"different\n")
        with self.assertRaisesRegex(ValueError, "upstream files differ"):
            prepare.overlay("example")
        (self.source / self.name).write_bytes(b"old\n")
        tree = prepare.overlay("example")
        path = self.root / "change.patch"
        path.write_text(path.read_text().replace("+new", "+other"))
        with self.assertRaisesRegex(ValueError, "patched sources differ"):
            prepare.overlay("example")
        self.assertEqual(prepare.read_tree(tree), {self.name: b"new\n"})

    def test_parallel_publish_and_symlink_rejection(self):
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            trees = list(pool.map(prepare.overlay, ["example"] * 4))
        self.assertEqual(len(set(trees)), 1)
        link = trees[0] / "nested-link"
        link.symlink_to(self.source, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "symlink"):
            prepare.overlay("example")

    def test_live_staging_excludes_local_state(self):
        for name in ("v1/modal_v1.py", "q4/kern/mk.cu", "q4/kern/dev.cuh",
                     "q4/kern/q4k.py", "ril/passthrough.jinja", "ril/local.py", "v1/.env"):
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"example")
        with patch.object(prepare, "overlay", return_value=self.source):
            os.environ["V1_SRC"] = str(self.source)
            prepare.set_live_source()
            files = prepare.read_tree(Path(os.environ["V1_SRC"]))
        self.assertIn("vllm_patch/" + self.name, files)
        self.assertIn("q4/kern/mk.cu", files)
        self.assertNotIn("ril/local.py", files)
        self.assertNotIn("v1/.env", files)


class TraceTests(unittest.TestCase):
    def test_overlapping_streams(self):
        def event(ts, dur):
            return dict(cat="kernel", name="example", ts=ts, dur=dur)

        # The oldest event covers many later kernels. A fixed lookback would
        # insert a false idle gap and stop measuring before the first event ends.
        trace = [event(0, 100_000)] + [event(100 * i, 100) for i in range(1, 12)]
        trace += [event(80_000, 100), event(150_000, 1000)]
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "events.json.gz"
            with gzip.open(path, "wt") as out:
                json.dump({"traceEvents": list(reversed(trace))}, out)
            text = summarize(path)
        self.assertEqual(text.count(" request "), 2)
        self.assertIn("100.0 ms, busy 100.0 ms, events 13", text)
        self.assertIn("100.0/100.0 ms n=13", text)
        self.assertIn("1.0 ms, busy 1.0 ms, events 1", text)
        self.assertIn("other 101.2", text)


if __name__ == "__main__":
    unittest.main()
