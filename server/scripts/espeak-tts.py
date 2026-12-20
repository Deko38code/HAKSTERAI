#!/usr/bin/env python3
"""Phantom voice — offline text-to-speech for the /api/voice/tts route.

Why this exists: the site's call feature used window.speechSynthesis, which on
Firefox (desktop and Android) frequently exposes zero voices and then speaks
silently — the UI looked fine and nothing was audible. This produces real audio
on the server so every browser can hear the agent.

Speaks through the eSpeak-NG shared library that is already installed
(libespeak-ng.so.1 + espeak-ng-data), via ctypes. No package is installed, no
process argument carries the text, and nothing is written to disk: UTF-8 text
arrives on stdin, a mono 16-bit WAV is written to stdout.

Usage:
  python3 -I espeak-tts.py [--voice gmw/en-GB-x-rp] [--rate 168] [--pitch 42]
                           [--range 45] [--volume 92] [--gap 4]
  echo "text" | python3 -I espeak-tts.py --voice gmw/en-GB-x-rp > out.wav

Voice identifiers are eSpeak-NG's (`gmw/en-GB-x-rp` = British received
pronunciation, `gmw/en` = British, `gmw/en-US` = American). The default is the
British RP male at a slightly lowered pitch and a calm rate: the Phantom
operator timbre.

Exit codes: 0 ok, 2 bad usage, 3 text empty, 4 library unavailable, 5 synthesis
produced no audio.
"""
import ctypes
import ctypes.util
import io
import os
import sys
import wave

MAX_TEXT = 6000  # hard ceiling; the route caps at 1500 before we get here

AUDIO_OUTPUT_RETRIEVAL = 1
espeakCHARS_UTF8 = 1
espeakENDPAUSE = 0x1000
# espeak parameter ids
RATE, VOLUME, PITCH, RANGE, PAUSE = 1, 2, 3, 4, 6


def parse_args(argv):
    opts = {
        "voice": "gmw/en-GB-x-rp",
        "rate": 168,
        "pitch": 42,
        "range": 45,
        "volume": 92,
        "gap": 4,
    }
    i = 0
    while i < len(argv):
        a = argv[i]
        if a.startswith("--") and i + 1 < len(argv):
            key = a[2:]
            if key not in opts:
                sys.stderr.write("unknown option %s\n" % a)
                sys.exit(2)
            try:
                opts[key] = int(argv[i + 1]) if key != "voice" else str(argv[i + 1])[:32]
            except ValueError:
                sys.stderr.write("bad value for %s\n" % a)
                sys.exit(2)
            i += 2
            continue
        sys.stderr.write("bad argument %s\n" % a)
        sys.exit(2)
    return opts


def load_library():
    candidates = ["libespeak-ng.so.1", "libespeak-ng.so"]
    found = ctypes.util.find_library("espeak-ng")
    if found:
        candidates.append(found)
    for name in candidates:
        try:
            return ctypes.CDLL(name)
        except OSError:
            continue
    sys.stderr.write("espeak-ng library not available\n")
    sys.exit(4)


def synthesize(text, opts):
    lib = load_library()

    lib.espeak_Initialize.restype = ctypes.c_int
    lib.espeak_Initialize.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
    lib.espeak_SetVoiceByName.restype = ctypes.c_int
    lib.espeak_SetVoiceByName.argtypes = [ctypes.c_char_p]
    lib.espeak_SetParameter.restype = ctypes.c_int
    lib.espeak_SetParameter.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_int]
    lib.espeak_Synth.restype = ctypes.c_int
    lib.espeak_Synth.argtypes = [
        ctypes.c_void_p, ctypes.c_size_t, ctypes.c_uint, ctypes.c_int,
        ctypes.c_uint, ctypes.c_uint, ctypes.POINTER(ctypes.c_uint), ctypes.c_void_p,
    ]
    lib.espeak_Synchronize.restype = ctypes.c_int
    lib.espeak_Synchronize.argtypes = []
    lib.espeak_Terminate.restype = ctypes.c_int
    lib.espeak_Terminate.argtypes = []

    sample_rate = lib.espeak_Initialize(AUDIO_OUTPUT_RETRIEVAL, 0, None, 0)
    if sample_rate <= 0:
        sys.stderr.write("espeak_Initialize failed\n")
        sys.exit(4)

    buffer = bytearray()

    def callback(wav, numsamples, events):
        if numsamples and wav:
            buffer.extend(ctypes.string_at(wav, numsamples * 2))
        return 0

    cb_type = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p)
    c_cb = cb_type(callback)
    lib.espeak_SetSynthCallback(c_cb)

    for candidate in (opts["voice"], "gmw/en", "gmw/en-US", "en"):
        if not candidate:
            continue
        if lib.espeak_SetVoiceByName(candidate.encode("utf-8")) == 0:
            if candidate != opts["voice"]:
                sys.stderr.write("voice %s unavailable, using %s\n" % (opts["voice"], candidate))
            break
    else:
        sys.stderr.write("no English voice available\n")
        sys.exit(4)

    lib.espeak_SetParameter(RATE, int(opts["rate"]), 0)
    lib.espeak_SetParameter(VOLUME, int(opts["volume"]), 0)
    lib.espeak_SetParameter(PITCH, int(opts["pitch"]), 0)
    lib.espeak_SetParameter(RANGE, int(opts["range"]), 0)
    lib.espeak_SetParameter(PAUSE, int(opts["gap"]), 0)

    raw = text.encode("utf-8")
    uid = ctypes.c_uint(0)
    # size includes the NUL terminator; position_type 1 = character offset.
    lib.espeak_Synth(raw, len(raw) + 1, 0, 1, espeakENDPAUSE, espeakCHARS_UTF8,
                     ctypes.byref(uid), None)
    lib.espeak_Synchronize()
    lib.espeak_Terminate()
    return bytes(buffer), int(sample_rate or 22050)


def main():
    opts = parse_args(sys.argv[1:])
    text = sys.stdin.read(MAX_TEXT)
    text = " ".join(text.split())
    if not text:
        sys.exit(3)
    pcm, rate = synthesize(text, opts)
    if not pcm:
        sys.exit(5)
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
    sys.stdout.buffer.write(out.getvalue())
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
