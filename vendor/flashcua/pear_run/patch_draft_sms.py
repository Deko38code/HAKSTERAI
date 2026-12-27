B = "pear/pear/models/qwen3_5/deploy/blackwell/nvfp4/"
p = B + "schedule.py"; s = open(p).read()
s = s.replace("B_CHUNKS, SFB_CHUNKS = 36, 20  # (B_CHUNKS raised from 35: one op needs 36 on 144 SMs)  #", "B_CHUNKS, SFB_CHUNKS = 35, 20  #")
assert "B_CHUNKS, SFB_CHUNKS = 35, 20  #" in s
a = "        assert len(lists) == self.nsm and self.draft_instrs is None\n"
assert s.count(a) == 1
s = s.replace(a, "        # (a draft planned for fewer SMs than the step: the remaining SMs have no draft instructions)\n"
                 "        lists = list(lists) + [[] for _ in range(self.nsm - len(lists))]\n" + a)
open(p, "w").write(s)
p = B + "csrc/megakernel.cu"; s = open(p).read()
assert s.count("constexpr int B_CHUNKS = 36;") == 1
s = s.replace("constexpr int B_CHUNKS = 36;", "constexpr int B_CHUNKS = 35;")
open(p, "w").write(s)
p = B + "draft/proposal.py"; s = open(p).read()
a = 'self.num_sms = __import__("os").environ.get("PEAR_NUM_SMS") and int(__import__("os").environ["PEAR_NUM_SMS"]) or '
assert s.count(a) == 1
s = s.replace(a, 'self.num_sms = __import__("os").environ.get("PEAR_NUM_SMS_DRAFT") and int(__import__("os").environ["PEAR_NUM_SMS_DRAFT"]) or __import__("os").environ.get("PEAR_NUM_SMS") and int(__import__("os").environ["PEAR_NUM_SMS"]) or ')
open(p, "w").write(s)
p = "modal_pear.py"; s = open(p).read()
a = "{('export PEAR_SMS_SCAN=' + sms) if '-' in sms else ('export PEAR_NUM_SMS=' + sms) if sms else ''}"
assert s.count(a) == 1
s = s.replace(a, "{('export PEAR_NUM_SMS_DRAFT=' + sms[1:]) if sms.startswith('d') else ('export PEAR_SMS_SCAN=' + sms) if '-' in sms else ('export PEAR_NUM_SMS=' + sms) if sms else ''}")
a = '''        "pear_mk_fp4_scan": (NV, [], [0.0, 1.0], "96-148"),'''
assert s.count(a) == 1
s = s.replace(a, a + '''
        "pear_mk_fp4_d144": (NV, [], [0.0, 1.0], "d144"),     # the step on all 148 SMs, the draft planned for 144''')
open(p, "w").write(s)
print("ok")
