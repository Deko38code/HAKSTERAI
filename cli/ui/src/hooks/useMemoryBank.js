import { useEffect, useState } from 'react';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { haksterDir } from '../../../src/home-dir.js';

/* useMemoryBank — the memory banks the server's autolearn writes, read
 * in-process.
 *
 * "and add the memory bank / wired to haksterai clusters" (owner, 2026-11-23).
 * The server keeps its banks at ~/.hakster/memories/banks/<section-slug>.json
 * (autolearn.js: bankPath / readBank / addMemoryToBank), and pullMemoryBanks
 * turns them into the clustered digest an agent starts a task with. The TUI
 * shows the same files, so what the sidebar says and what the next run recalls
 * cannot tell two different stories.
 *
 * Read-only and shell-free: one readdir and one read per bank, every 10 s. Only
 * counts, slugs, tags and the newest bankedAt leave this module — never an
 * observation's text — so nothing from a bank is echoed into the transcript.
 * If the directory or a bank is missing the fields stay null and the panel
 * shows '—'; nothing is guessed and nothing throws into the render path.
 *
 * The tick is asynchronous on purpose. Reading these files synchronously froze
 * the whole TUI whenever the disk was busy — on 2026-12-01 a page-starved box
 * turned every 10 s tick into a multi-second stall of the header and panels
 * (owner: "need the cli to run like butter smooth"). `readMemoryBanks` stays
 * synchronous for one-shot callers; the live tick uses the async twin, one
 * read in flight at a time, so a slow drive costs a pending promise and never a
 * frame.
 */
const BANK_DIR = path.join(haksterDir(), 'memories', 'banks');

/** Count parsed banks into the panel's reading. Pure — no I/O, no clock but one. */
function tally(loaded) {
  const banks = [];
  const tagCounts = new Map();
  let total = 0;
  let newest = null;
  for (const { slug, entries } of loaded) {
    let last = 0;
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      for (const tag of Array.isArray(entry.tags) ? entry.tags : []) {
        const key = String(tag).trim().toLowerCase();
        if (!key) continue;
        tagCounts.set(key, (tagCounts.get(key) || 0) + 1);
      }
      const ts = Date.parse(entry.bankedAt || entry.timestamp || '') || 0;
      if (ts > last) last = ts;
    }
    banks.push({ slug, entries: entries.length, last });
    total += entries.length;
    if (last && (!newest || last > newest.last)) newest = { slug, last };
  }
  banks.sort((a, b) => b.entries - a.entries || a.slug.localeCompare(b.slug));
  const topTags = [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
  return { banks, total, clusters: tagCounts.size, topTags, newest, sampledAt: Date.now() };
}

export function readMemoryBanks(dir = BANK_DIR) {
  let files;
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return null;
  }
  const loaded = [];
  for (const file of files) {
    let entries;
    try {
      entries = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    } catch {
      continue; // a half-written bank is skipped, not counted as empty
    }
    if (Array.isArray(entries)) loaded.push({ slug: file.replace(/\.json$/, ''), entries });
  }
  return tally(loaded);
}

/** The same reading, off the render thread. */
export async function readMemoryBanksAsync(dir = BANK_DIR) {
  let files;
  try {
    files = (await fs.promises.readdir(dir)).filter((f) => f.endsWith('.json'));
  } catch {
    return null;
  }
  const parsed = await Promise.all(
    files.map(async (file) => {
      try {
        const entries = JSON.parse(await fs.promises.readFile(path.join(dir, file), 'utf8'));
        return Array.isArray(entries) ? { slug: file.replace(/\.json$/, ''), entries } : null;
      } catch {
        return null; // half-written or unreadable — skipped, never counted as empty
      }
    }),
  );
  return tally(parsed.filter(Boolean));
}

export default function useMemoryBank(intervalMs = 10000) {
  const [state, setState] = useState(null);
  useEffect(() => {
    let alive = true;
    let inFlight = false;
    const tick = async () => {
      if (inFlight || !alive) return;
      inFlight = true;
      try {
        const next = await readMemoryBanksAsync();
        if (alive && next) setState(next);
      } catch {
        /* leave the last reading */
      } finally {
        inFlight = false;
      }
    };
    tick();
    const id = setInterval(tick, intervalMs);
    try {
      if (typeof id.unref === 'function') id.unref();
    } catch {
      /* Bun timers always have unref; never let that break the tick */
    }
    return () => { alive = false; clearInterval(id); };
  }, [intervalMs]);
  return state;
}
