"""Every form in which the model has been seen to write a program, whole and growing piece by piece; with files: no readable program may change."""
import json
import random
import re
import sys

from session import closing as C, program as Q


def P(answer, over):
    return Q(answer, over)[0]


T = [("「click!467,763」", "«click!467,763»"), ("click!1,2", "«click!1,2»"), ("click!1,2>done!", "«click!1,2>done!»"), ("«click!1,2»", "«click!1,2»"), ("«click!1,2」", "«click!1,2»"), ('「type!"「hi」 \\" x"」', '«type!"「hi」 \\" x"»'),
     ('I click.\n\n«type!"a」b">key!return»', 'I click.\n\n«type!"a」b">key!return»'), ("Done. 「done!」", "Done. «done!»"), ("The browser is open.", "The browser is open."), ("see 「Title」 now «noop!»", "see 「Title」 now «noop!»"), ("『noop!』", "«noop!»"),
     ("the menu is open «click!3,4»", "the menu is open «click!3,4»"), ("«done!»\n「noop!」", "«done!»"), ("", ""), ("think\nCheapest is the green one.\nclick!492,311", "think\nCheapest is the green one.\n«click!492,311»"), ("type it\nclick!1,2\nok", "type it\n«click!1,2»"),
     ('type!"two\nlines">key!return', '«type!"two\nlines">key!return»'), ("wow! click here", "wow! click here"), ("clicking the target", "clicking the target"), ("I use click!1,2 then", "I use click!1,2 then"), ("click", "click"), ("done!", "«done!»"), ("«noop", "«noop»"), ("  noop!", "  «noop!»"),
     ("«click!655,713!»", "«click!655,713»"), ('«key!"a"!>move!640,400!»', '«key!"a">move!640,400»'), ('«type!"wow!">key!"!">click!»', '«type!"wow!">key!"!">click!»'), ("It is 5! «done!»", "It is 5! «done!»"),
     ('«key!cmd,space>wait!1>type!"Mail"»', '«key!cmd,space»'), ('«key!cmd,space>pause!1>type!"Mail"»', '«key!cmd,space»'), ("«click!1,2>noop!»", "«click!1,2»"), ("«click!30,8>noop!>click!46,131>noop!»", "«click!30,8»"), ("«noop!>noop!»", "«noop!»"),
     ("«pause!2»", "«noop!»"), ("«noop!»", "«noop!»"), ("«noop!", "«noop!»"), ('«left!7,1>key!cmd,a>type!"x"»', "«left!7,1»"), ("«click!1,2>ctrl,u>done!»", "«click!1,2>ctrl,u»"), ('«type!"a>noop!>b">done!»', '«type!"a"»'),
     ("«click!1,2 > done!»", "«click!1,2 > done!»"), ("「click!1,2>noop!」", "«click!1,2»"), ("click!1,2>noop!>click!3,4", "«click!1,2»"), ("«click!1,2»\n«key!a»", "«click!1,2»"), ("«done!>", "«done!»"),
     ('<type!"chrome">', '«type!"chrome"»'), ('<click!640,280>key!ctrl,a>key!Delete>', "«click!640,280>key!ctrl,a>key!Delete»"), ('<click!640,280>key!ctrl,a>key!Delete', "«click!640,280>key!ctrl,a>key!Delete»"), ("I open it.\n<click!1,2>\n<key!a>", "I open it.\n«click!1,2»"),
     ("`click!1,2`", "«click!1,2»"), ("[click!1,2]", "«click!1,2»"), ("<<click!1,2>>", "«click!1,2»"), ("```\nclick!1,2\n```", "```\n«click!1,2»"), ("<b>bold</b>", "<b>bold</b>"), ("<key!a><noop!>", "«key!a»"), ("- milk\n- eggs", "- milk\n- eggs"), ("- click!1,2", "«click!1,2»"),
     ('<key!cmd,space>wait!1>type!"x">', "«key!cmd,space»"), ("<noop!>", "«noop!»"), ('«type!"Il a dit « bonjour » et il est parti.">key!return»', '«type!"Il a dit \\u00ab bonjour \\u00bb et il est parti.">key!return»'), ('«type!"«Привет», сказал он."»', '«type!"\\u00abПривет\\u00bb, сказал он."»'), ('«type!"Er sagte »ja« und ging."»', '«type!"Er sagte \\u00bbja\\u00ab und ging."»'),
     ('«type!"ohne »Ende«">key!return»', '«type!"ohne \\u00bbEnde\\u00ab">key!return»'), ('«type!"sheets,»>key!Return>type!"x"»', '«type!"sheets,"»'), ('«type!"« offen»', '«type!"\\u00ab offen\\u00bb"»'), ('«answer!\\"It is open\\">done!»', '«answer!"It is open">done!»'), ('«type!\\"abc»', '«type!"abc"»'), ('«click!280,73>type!"flights.google.com>key!return»', '«click!280,73>type!"flights.google.com">key!return»'), ('«type!"a»', '«type!"a"»'), ('«type!"wikipedia.org>key!return"»', '«type!"wikipedia.org">key!return»'),
     ('«type!"5 > 3 and a>b">key!return»', '«type!"5 > 3 and a>b">key!return»'), ('«type!"x>key!"+">click!1,2»', '«type!"x">key!"+">click!1,2»'), ('«type!"say \\"hi\\">key!return»', '«type!"say \\"hi\\"">key!return»'), ('«type!"two\nlines»', '«type!"two\nlines"»'), ('«type!"abc', '«type!"abc"»'), ("«click!1,2", "«click!1,2»"),
     ('«answer!"It is open.>done!»', '«answer!"It is open.">done!»'), ('«type!"a\\u00bb b"»', '«type!"a\\u00bb b"»'), ('<key!cmd,space>\n<type!"chrome">\n<noop!>', "«key!cmd,space»"), ("«click!7,1»</think>«click!7,1»", "«click!7,1»"), ('<type!"a > b">key!return>', '«type!"a > b">key!return»'), ("a < b and done!", "a < b and done!")]
bad = 0
def grow(a, seed):
    random.seed(seed); k, last = 0, ""
    while k < len(a):
        k = min(len(a), k + random.randint(1, 4)); r = P(a[:k], False)
        if not r.startswith(last): return repr((a[:k], last, r))
        last = r
    return None if P(a, True).startswith(last) else repr((a, last, P(a, True)))
for a, b in T:
    if P(a, True) != b: bad += 1; print("WRONG", repr(a), repr(P(a, True)))
    for s in range(60):
        if e := grow(a, s): bad += 1; print("CHANGED", e); break
for a, b in (("The browser is open.", "sentence"), ("All set! Enjoy!", "sentence"), ("It shows 4183.done!", "done"), ("Task is complete. done!", "done"), ("", ""), ("«done!»", ""), ("<<<type!\"chrome\">", ""), ("I will click!1,2 now", ""), ("((noop!))", ""), ("Hit! Want me to go on?", "sentence")):
    if C(a) != b: bad += 1; print("WRONG closing", repr(a), repr(C(a)))
n = new = cut = 0
for f in sys.argv[1:]:
    with open(f) as source:
        o = json.load(source)
    for x in o.get("turns", []) if isinstance(o, dict) else o:
        t = x.get("text") if isinstance(x, dict) else None
        if not t: continue
        n += 1
        if e := grow(t, n): bad += 1; print("CHANGED", e[:300])
        r, ends = Q(t, True); r = r if "\\u00" in t else r.replace("\\u00ab", "«").replace("\\u00bb", "»"); new += "«" in r and "«" not in t; cut += ends and t.strip() not in ("«noop!»",)
        if "«" in t and not ends and r != t and r != t + "»" and r != t + '"»' and not t.endswith(">") and not t.startswith("<") and "」" not in t and '!\\"' not in t and not re.search(r'[\d")]!|^\s*[a-z]+!', t, re.M): bad += 1; print("ALTERED", repr(t[:140]), repr(r[:140]))
print(f"{len(T)} built-in cases, {n} log answers, {new} added delimiters, {cut} early stops, {bad} faults")
if bad:
    raise SystemExit(1)
