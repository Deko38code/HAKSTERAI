"""Compare the streaming action parsers without controlling a desktop."""
import json
import random
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

LIVE = Path(__file__).resolve().parents[1] / "live"
sys.path.insert(0, str(LIVE))
from ril import Reader


def parse(chunks):
    reader = Reader()
    return [list(step) for part in chunks for step in reader.feed(part)]


def examples():
    programs = [
        '«click!511,413>type!"ok">done!»',
        '«type!"list [[12,34]]">key!cmd,t»',
        '«drag!0,0,999,999>scroll!-2,640,310»',
        '«click!81,24,(shift,cmd,)>right!11,99»',
        '«keydown!cmd>key!t>keyup!cmd»',
        '«noop!»', '«done!"line 1\\nline 2"»', '«fail!"can’t find it"»',
        r'«type!"a \" quote \\ slash \u00abtag\u00bb"»',
        '«note!42,23,"A > B">arrow!1,2,300,400»',
        'text «type!"é🙂 abc 中文"» more text «noop!»',
        '«type!"incomplete', '«?»«noop!»', '«no bang»', '«click!1,',
    ]
    rng = random.Random(42)
    for _ in range(120):
        x, y = rng.randrange(1280), rng.randrange(736)
        action = rng.choice(["move", "click", "double", "right", "point"])
        programs.append(f'«{action}!{x},{y}>type!"{x} & {y}">done!»')
    for program in programs:
        yield [program]
        yield list(program)
        for _ in range(3):
            chunks, pos = [], 0
            while pos < len(program):
                end = pos + rng.randint(1, 8)
                chunks.append(program[pos:end])
                pos = end
            yield chunks


SWIFT = """
import Foundation
let data = FileHandle.standardInput.readDataToEndOfFile()
let batches = try JSONDecoder().decode([[String]].self, from: data)
var results: [[[Any]]] = []
for batch in batches {
    var reader = RilReader()
    var steps: [[Any]] = []
    for part in batch {
        for step in reader.feed(Substring(part)) {
            switch step {
            case let .event(name, args, keys): steps.append(["event", name, args, keys])
            case let .text(text): steps.append(["text", text])
            case let .bad(text): steps.append(["bad", text])
            }
        }
    }
    results.append(steps)
}
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: results))
"""


class ParserTest(unittest.TestCase):
    def test_click_as_soon_as_delimited(self):
        reader = Reader()
        self.assertEqual(reader.feed("«click!511,41"), [])
        self.assertEqual(reader.feed("3>ty"), [("event", "click", ["511", "413"], [])])
        self.assertEqual(reader.feed('pe!"ok'), [("text", "ok")])
        self.assertEqual(reader.feed('">done!»'), [("event", "done", [], [])])

    def test_quoted_text(self):
        chunks = [r'«type!"\u0', r'0abx\u00bb', r' > \"', '"»']
        self.assertEqual("".join(step[1] for step in parse(chunks)), '«x» > "')

    @unittest.skipUnless(shutil.which("swiftc"), "Swift compiler unavailable")
    def test_swift_matches_python(self):
        batches = list(examples())
        with tempfile.TemporaryDirectory() as d:
            main = Path(d) / "main.swift"
            main.write_text(SWIFT)
            binary = Path(d) / "parser"
            subprocess.run(["swiftc", str(LIVE / "mac/Sources/Live/Ril.swift"), str(main),
                            "-o", str(binary)], check=True)
            result = subprocess.run([str(binary)], input=json.dumps(batches).encode(),
                                    stdout=subprocess.PIPE, check=True)
        swift = json.loads(result.stdout)
        self.assertEqual(len(swift), len(batches))
        for parts, steps in zip(batches, swift):
            with self.subTest(parts=parts):
                self.assertEqual(parse(parts), steps)


if __name__ == "__main__":
    unittest.main()
