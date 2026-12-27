// threadsEngine probe — exercises the real module against a throwaway data dir.
// Offline: no network, no Threads credential. The publish path is proven to
// REFUSE and to name what it needs, which is the part that matters here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-probe-'));
process.env.HAKSTER_THREADS_DATA_DIR = tmp;
delete process.env.THREADS_ACCESS_TOKEN;
delete process.env.THREADS_USER_ID;

const require = createRequire(import.meta.url);
const eng = require('../src/threadsEngine.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
};

console.log('threadsEngine probe');

/* 1. Brief validation refuses to invent anything. */
const empty = eng.normalizeBrief({});
ok('empty brief refused', empty.ok === false && empty.problems.length >= 3);
const noProof = eng.normalizeBrief({ product: 'X', audience: 'Y', painPoints: ['p'] });
ok('brief without a real number/proof refused', noProof.ok === false && noProof.problems.join(' ').includes('numbers'));

/* 2. A real brief normalizes, with a rotating case per post. */
const brief = {
  product: 'haksterAi',
  audience: 'solo devs running their own servers',
  niche: 'self-hosted AI agents',
  topic: 'self-hosted AI agents',
  outcome: 'an agent you actually own and can read',
  window: '8 months',
  price: '$29/mo',
  link: 'https://haksterai.com',
  painPoints: [
    'paying per-token for an agent that forgets everything',
    'watching a $40 API bill turn into $400 with nothing to show',
    'a chat UI that cannot touch the machine it runs on',
  ],
  numbers: [{ value: '62%', label: 'agent API spend cut' }],
  proofs: [{ claim: 'cut monthly agent spend 62%', change: 'batched tool calls instead of one request per tool' }],
  beliefs: ['more model context is the answer'],
  dmKeyword: 'setup',
};
const saved = eng.saveBrief(brief);
ok('real brief saves', saved.ok === true && saved.brief.product === 'haksterAi');
ok('cases rotate per post', saved.brief.cases.length >= 1 && saved.brief.cases[0].pain.includes('paying'));

/* 3. A 30-day plan: 90 posts, all unique, all within Threads limits. */
const gen = eng.generatePlan(saved.brief, { days: 30, startDate: '2027-01-04' });
ok('plan generates 90 posts', gen.ok === true && gen.posts.length === 90, gen.ok ? String(gen.posts.length) : gen.error);
const texts = gen.posts.map((p) => p.text);
ok('every post is unique copy', new Set(texts).size === texts.length, `${new Set(texts).size}/${texts.length} unique`);
ok('every post passes the link/hashtag/length rules',
  gen.posts.every((p) => eng.validateText(p.text).ok),
  gen.posts.map((p) => eng.validateText(p.text).problems.join(',')).filter(Boolean)[0] || '');
ok('posts are ≤ 500 chars', gen.posts.every((p) => p.text.length <= 500));
ok('all five post types are used', new Set(gen.posts.map((p) => p.type)).size === 5);
ok('no day repeats one type three times',
  Array.from({ length: 30 }, (_, d) => new Set(gen.posts.filter((p) => p.day === d + 1).map((p) => p.type)).size).every((n) => n >= 2));
ok('first post lands on the start date (local calendar)', gen.posts[0].localDate === '2027-01-04', gen.posts[0].localDate);
ok('slots are respected', gen.posts.slice(0, 3).map((p) => p.slot).join(',') === '08:30,13:00,19:30');

/* 4. Persisted queue: replanning in append mode creates nothing new. */
const p1 = eng.plan({ days: 30, startDate: '2027-01-04' });
ok('plan persists', p1.ok === true && p1.created === 90, JSON.stringify(p1.created));
const p2 = eng.plan({ days: 1, startDate: '2027-01-04', replacePending: false });
ok('append-mode re-plan adds one more day of unique copy', p2.ok === true && p2.created === 3, p2.ok ? String(p2.created) : p2.error);
ok('queue holds exactly 93 drafts', eng._internal.readState().posts.length === 93, String(eng._internal.readState().posts.length));
const allTexts = eng._internal.readState().posts.map((p) => p.text);
ok('queue has no duplicate copy', new Set(allTexts).size === allTexts.length, `${new Set(allTexts).size}/${allTexts.length}`);
const p3 = eng.plan({ days: 30, startDate: '2027-01-04' });
ok('replacing drafts leaves exactly one month', p3.ok === true && eng._internal.readState().posts.length === 90, String(eng._internal.readState().posts.length));

/* 5. Two gates on publishing. */
const first = eng._internal.readState().posts[0];
const noApproval = await eng.publish(first.id, {});
ok('publish refuses without approved:true', noApproval.ok === false && /approval required/.test(noApproval.error));
const draftGate = await eng.publish(first.id, { approved: true });
ok('publish refuses a post still marked draft', draftGate.ok === false && /approve it before/.test(draftGate.error));
const approved = eng.approve(first.id, true);
ok('approve marks the post approved', approved.ok === true && approved.post.status === 'approved');
const noCreds = await eng.publish(first.id, { approved: true });
ok('publish with no credential reports configured:false', noCreds.ok === false && noCreds.configured === false);
ok('publish names both missing env vars',
  Array.isArray(noCreds.needs) && noCreds.needs.includes('THREADS_ACCESS_TOKEN') && noCreds.needs.includes('THREADS_USER_ID'),
  JSON.stringify(noCreds.needs));
ok('a credential-less publish leaves the post approved, never marked posted',
  eng._internal.readState().posts.find((p) => p.id === first.id).status === 'approved');
ok('the missing-credential reason is recorded on the post',
  /not configured/.test(String(eng._internal.readState().posts.find((p) => p.id === first.id).error || '')));

/* 6. Metrics + report: honest sample labels. */
const persisted = eng._internal.readState().posts.filter((p) => p.status === 'draft');
ok('the approved-but-unpublished post is still in the queue', eng._internal.readState().posts.filter((p) => p.status === 'approved').length === 1);
ok('metrics are recorded against a real queued post',
  eng.recordMetrics(persisted[0].id, { views: 1200, replies: 14, follows: 6 }).ok === true);
eng.recordMetrics(persisted[1].id, { views: 400, replies: 2, follows: 1 });
const rep = eng.report();
ok('report counts only measured posts', rep.measured === 2, String(rep.measured));
ok('report groups by type', Array.isArray(rep.byType) && rep.byType.length >= 1);
ok('small samples are labelled insufficient', rep.byType.every((t) => t.confidence === 'insufficient'));
ok('report carries the sample-size rule', /5\+ measured posts/.test(rep.rule));

/* 7. Reply engine: the 20-reply rule, tracked per day. */
const rp = eng.replyPlan(saved.brief, '2027-01-04');
ok('reply quota defaults to 20', rp.quota === 20 && rp.remaining === 20);
ok('reply plan names the freshness window', /5–60 minutes old/.test(rp.window));
ok('reply plan carries real search terms', rp.terms.includes('self-hosted AI agents'));
const inc = eng.setReplies('2027-01-04', 5, 'inc');
ok('reply count increments', inc.done === 5);
const rp2 = eng.replyPlan(saved.brief, '2027-01-04');
ok('remaining reflects the increment', rp2.done === 5 && rp2.remaining === 15 && rp2.onTrack === false);

/* 8. DM flow is a real sequence, not a slogan. */
const dm = eng.dmScripts(saved.brief);
ok('DM flow has the five steps', dm.steps.length === 5 && dm.steps.map((s) => s.name).join(',') === 'Qualify,Mirror,Offer,Objection,Follow-up');
ok('DM flow uses the brief keyword', eng.normalizeBrief(brief).brief.dmKeyword === 'SETUP');

/* 9. Status never leaks a credential. */
const st = eng.status();
const stJson = JSON.stringify(st);
ok('status reports threads unconfigured', st.configured === false && st.needs.length === 2);
ok('status carries no token value', !/THREADS_ACCESS_TOKEN=/.test(stJson) && !stJson.includes('access_token='));
ok('status counts the queue', st.counts.draft === 89 && st.counts.approved === 1 && st.counts.failed === 0, JSON.stringify(st.counts));

/* 10. Exhaustion is reported, not faked. */
const thin = eng.normalizeBrief({ product: 'X', audience: 'Y', painPoints: ['one pain'], numbers: [{ value: '1', label: 'one' }] });
const thinPlan = eng.generatePlan(thin.brief, { days: 30 });
ok('thin brief is told copy space is exhausted', thinPlan.ok === false && /exhausted/.test(thinPlan.error), thinPlan.error);

console.log(`\n${pass} passed, ${fail} failed`);
fs.rmSync(tmp, { recursive: true, force: true });
assert.equal(fail, 0, `${fail} check(s) failed`);
