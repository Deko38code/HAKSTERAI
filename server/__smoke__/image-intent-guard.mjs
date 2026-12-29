/**
 * Regression guard for the "saying `logo` fires a Pollinations generation" bug.
 *
 * Owner, 2026-12-29: "every time i say logo it starts generating pollination
 * image ... only need it making images logos is when need, not just when logo
 * is typed". The old matcher had `logo` in BOTH its verb list and its noun list,
 * so any sentence with the word satisfied both sides.
 *
 * This runs the REAL function source lifted out of server/src/index.js against
 * the phrases that used to misfire, so the guard cannot drift from the code.
 *
 *   node server/__smoke__/image-intent-guard.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcPath = path.join(here, '..', 'src', 'index.js');
const src = fs.readFileSync(srcPath, 'utf8');

const START = '  function getLastUserImageIntent() {';
const END = '  async function runDirectImageIntent(';
const i = src.indexOf(START);
const j = src.indexOf(END, i);
if (i === -1 || j === -1) {
  console.error('FAIL: could not locate getLastUserImageIntent in server/src/index.js');
  process.exit(1);
}
const fnSrc = src.slice(i, j);

const getMessageText = (content) => (Array.isArray(content)
  ? content.filter((p) => p?.type === 'text').map((p) => p.text || '').join('\n')
  : String(content || ''));

const makeMatcher = new Function(
  'messages',
  'getMessageText',
  `${fnSrc}\n  return getLastUserImageIntent;`,
);

const intentFor = (text, { withImage = false } = {}) => {
  const content = withImage
    ? [{ type: 'text', text }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }]
    : text;
  return makeMatcher([{ role: 'user', content }], getMessageText)();
};

// ── the phrases that must NOT generate art ─────────────────────────────────
const mustNot = [
  'logo',
  'the logo looks great',
  'no you killed it one shot logo looks great',
  'good job on the logo',
  'fix the logo file',
  'fix the logo in the navbar',
  'why is the logo broken',
  'the logo is on the left',
  'make the logo bigger',
  'make the logo smaller on mobile',
  'update the logo color in the css',
  'what does the logo look like',
  'show me the logo',
  'where is the logo stored',
  'we have a logo already',
  'the page shows an icon',
  'this image is 200kb',
  'create a new page that uses logo-v4.png',
  'create a new cli/logo.js module',
  'build the docker image',
  'push the container image to the registry',
  'check the disk image size',
  'i need to fix the logo spacing',
  'the icon is missing from the manifest',
  'logo.js',
  "don't generate an image",
  'no need to make a logo',
];

// ── the phrases that MUST still generate art ───────────────────────────────
const mustGenerate = [
  ['generate a logo for my app called CineVault', 'logo'],
  ['make me a logo for a coffee shop', 'logo'],
  ['create a logo, dark background, gold arc', 'logo'],
  ['draw a dragon on a hill', 'generate'],
  ['generate an image of a sunset over the bay', 'generate'],
  ['design a banner for the site header', 'generate'],
  ['I need a logo for my new IPTV app', 'logo'],
  ['a logo for a security company', 'logo'],
  ['make a new icon set for the app', 'generate'],
  ['upscale this image', 'enhance', true],
  ['enhance this photo', 'enhance', true],
  ['remove the background from this picture', 'edit', true],
  ['edit this image to add a red border', 'edit', true],
];

let pass = 0;
const fails = [];

for (const text of mustNot) {
  const got = intentFor(text);
  if (got === null) { pass++; continue; }
  fails.push(`MUST NOT generate but did  -> intent=${got.operation} :: "${text}"`);
}

for (const [text, expectedOp, withImage] of mustGenerate) {
  const got = intentFor(text, { withImage: !!withImage });
  if (got === null) { fails.push(`MUST generate but skipped -> expected=${expectedOp} :: "${text}"`); continue; }
  if (got.operation !== expectedOp) { fails.push(`operation mismatch -> got=${got.operation} want=${expectedOp} :: "${text}"`); continue; }
  pass++;
}

const total = mustNot.length + mustGenerate.length;
console.log(`image-intent guard: ${pass}/${total} passed`);
if (fails.length) {
  for (const f of fails) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log('  ✓ every "logo" mention stays conversation; every real request still draws');
