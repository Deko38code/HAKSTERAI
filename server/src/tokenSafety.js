'use strict';

/**
 * tokenSafety.js — pre-buy contract safety for the memecoin terminal.
 *
 * Why this exists: a memecoin is a contract, and the contract can be written so
 * the buyer cannot sell. Price charts never show that; the contract does. This
 * module reads two keyless sources and answers one question — "would buying
 * this hand someone the ability to take my money?" — before any position is
 * opened.
 *
 * Sources, both keyless (§9 — no credential to leak):
 *   • GoPlus  api.gopluslabs.io  — EVM chains (eth/bsc/base/…) and Solana
 *   • rugcheck api.rugcheck.xyz  — Solana mint/freeze authority, LP, holders
 *
 * The network part is `check()`. The decision part is the PURE `assess()`, so a
 * probe can exercise every rule against fixtures without touching the network
 * (§13, §50.1).
 *
 * Wording discipline: this never says "safe". It says no blocking risk was
 * found in the sources that answered. A verdict is a reading, not a promise.
 */

const GOPLUS = 'https://api.gopluslabs.io/api/v1';
const RUGCHECK = 'https://api.rugcheck.xyz/v1';

// DexScreener chainId → GoPlus EVM chain id.
const GOPLUS_CHAIN = {
  ethereum: 1, eth: 1,
  bsc: 56, bnb: 56,
  base: 8453,
  arbitrum: 42161, arbitrum_one: 42161,
  polygon: 137, matic: 137,
  avalanche: 43114, avax: 43114,
  optimism: 10,
};

const CACHE_TTL_MS = 60 * 1000;
const _cache = new Map();

// ---- small helpers -------------------------------------------------------

const num = (v) => {
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : null;
};
const flag = (v) => v === 1 || v === '1' || v === true;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

async function fetchJson(url, ms = 12000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(url, {
      signal: ctl.signal,
      headers: { accept: 'application/json', 'user-agent': 'haksterai-token-safety/1' },
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

function isSolana(chain) {
  const c = String(chain || '').toLowerCase();
  return c === 'solana' || c === 'sol';
}

// Highest single holder share, ignoring LP/market accounts and locked rows.
// rugcheck topHolders carry `pct` (0-100) and `insider`; GoPlus holders carry
// `percent` as a FRACTION string ("0.1040" = 10.40 %).
function topHolderPct(list, kind) {
  let worst = null;
  for (const h of Array.isArray(list) ? list : []) {
    if (!h || typeof h !== 'object') continue;
    if (flag(h.is_locked)) continue;
    let pct;
    if (kind === 'goplus') {
      const raw = num(h.percent);
      if (raw === null) continue;
      pct = raw <= 1 ? raw * 100 : raw;
    } else {
      pct = num(h.pct);
      if (pct === null) pct = num(h.percent);
      if (pct === null) continue;
    }
    if (pct > (worst === null ? -1 : worst)) worst = pct;
  }
  return worst;
}

// Unlocked share of the LP pool. GoPlus `lp_holders[].percent` is a fraction;
// `is_locked` marks burned/locked positions.
function lpUnlockedPct(list) {
  let unlocked = 0;
  let total = 0;
  for (const h of Array.isArray(list) ? list : []) {
    if (!h || typeof h !== 'object') continue;
    const raw = num(h.percent);
    if (raw === null) continue;
    const pct = raw <= 1 ? raw * 100 : raw;
    total += pct;
    if (!flag(h.is_locked)) unlocked += pct;
  }
  return total > 0 ? unlocked : null;
}

// ---- PURE: the verdict ---------------------------------------------------

/**
 * assess({ chain, rugcheck, goplus, goplusChain })
 * Every input is optional; missing sources simply contribute nothing, and the
 * result says which sources answered. Returns:
 *   { verdict: 'danger'|'caution'|'safe'|'unknown', score, blockers, warnings,
 *     flags, sources, note }
 */
function assess(input) {
  const src = input || {};
  const chain = String(src.chain || '').toLowerCase();
  const solana = isSolana(chain);
  const rc = src.rugcheck && typeof src.rugcheck === 'object' ? src.rugcheck : null;
  const gp = src.goplus && typeof src.goplus === 'object' ? src.goplus : null;

  const blockers = [];
  const warnings = [];
  const push = (arr, code, label, detail) => arr.push({ code, label, detail: detail || null });
  const flags = {};

  const sources = [];
  if (rc) sources.push({ name: 'rugcheck', ok: true });
  if (gp) sources.push({ name: 'goplus', ok: true });

  // ---- Solana: rugcheck is the primary reading ---------------------------
  if (solana && rc) {
    flags.rugged = rc.rugged === true;
    flags.mintAuthority = !!rc.mintAuthority;
    flags.freezeAuthority = !!rc.freezeAuthority;
    // Coverage guard. Measured live 2026-12-05 on USDC (a token nobody would
    // call a rug): rugcheck answers `markets: null`, `totalMarketLiquidity: 0`,
    // `totalHolders: 0` for a mint it simply does not index. Reading that zero
    // as "no liquidity, cannot exit" made a major token come back DANGER — a
    // confident claim the source never made (§13, §50.1). So market-derived
    // figures are only used when the report actually covers the token.
    const coverage = (Array.isArray(rc.markets) ? rc.markets.length > 0 : !!rc.markets) ||
      (num(rc.totalHolders) || 0) > 0;
    flags.hasCoverage = coverage;
    flags.liquidityUsd = coverage ? num(rc.totalMarketLiquidity) : null;
    flags.holderCount = coverage ? num(rc.totalHolders) : null;
    flags.riskScore = num(rc.score_normalised);
    flags.topHolderPct = topHolderPct(rc.topHolders, 'rugcheck');

    if (flags.rugged) {
      push(blockers, 'rugged', 'Already rugged', 'rugcheck marks this token as rugged');
    }
    if (flags.mintAuthority) {
      push(blockers, 'mint-authority', 'Mint authority live', 'the deployer can mint unlimited supply and dilute you to zero');
    }
    if (flags.freezeAuthority) {
      push(blockers, 'freeze-authority', 'Freeze authority live', 'the deployer can freeze your token account so you cannot sell');
    }
    for (const r of Array.isArray(rc.risks) ? rc.risks : []) {
      if (!r || typeof r !== 'object') continue;
      const lvl = String(r.level || '').toLowerCase();
      if (lvl === 'danger') {
        push(blockers, 'rugcheck-risk', r.name || 'Danger flag', r.description || null);
      } else if (lvl === 'warn') {
        // rugcheck's own warn tier is a real flag — mutable metadata on a live
        // token is how a name/image becomes a fake brand after you buy.
        push(warnings, 'rugcheck-warn', r.name || 'Warning flag', r.description || null);
      }
    }
    if (flags.topHolderPct !== null && flags.topHolderPct > 50) {
      push(blockers, 'holder-concentration', 'One wallet holds ' + flags.topHolderPct.toFixed(1) + '%',
        'a single holder can dump on you before you can exit');
    } else if (flags.topHolderPct !== null && flags.topHolderPct > 20) {
      push(warnings, 'holder-concentration', 'Top holder ' + flags.topHolderPct.toFixed(1) + '%', 'concentrated supply');
    }
    if (flags.liquidityUsd !== null && flags.liquidityUsd < 5000) {
      push(blockers, 'no-liquidity', 'Liquidity under $5,000',
        'there may be no buyer for your size — you could be unable to exit');
    }
    if (flags.riskScore !== null && flags.riskScore >= 80) {
      push(blockers, 'risk-score', 'rugcheck risk score ' + flags.riskScore, 'very high measured risk');
    } else if (flags.riskScore !== null && flags.riskScore >= 50) {
      push(warnings, 'risk-score', 'rugcheck risk score ' + flags.riskScore, 'elevated measured risk');
    }
    if (flags.holderCount !== null && flags.holderCount < 100) {
      push(warnings, 'few-holders', 'Only ' + flags.holderCount + ' holders', 'thin holder base');
    }
    if (!coverage) {
      // No market data is not the same as good news: the exit was not measured,
      // so the verdict cannot climb above caution on this source alone.
      push(warnings, 'unindexed', 'No market data for this mint',
        'rugcheck does not index a market for it, so liquidity and depth are unmeasured here');
    }
  }

  // ---- GoPlus: Solana-shaped or EVM-shaped -------------------------------
  if (gp) {
    const gpSolana = solana || gp.mintable !== undefined || gp.freezable !== undefined;
    if (gpSolana) {
      const mintable = gp.mintable && flag(gp.mintable.status);
      const freezable = gp.freezable && flag(gp.freezable.status);
      const closable = gp.closable && flag(gp.closable.status);
      const balMutable = gp.balance_mutable_authority && flag(gp.balance_mutable_authority.status);
      flags.goplusMintable = !!mintable;
      flags.goplusFreezable = !!freezable;
      if (mintable) push(blockers, 'goplus-mintable', 'Supply can be minted', 'mint authority is still active');
      if (freezable) push(blockers, 'goplus-freezable', 'Accounts can be frozen', 'a holder can be frozen out of selling');
      if (flag(gp.non_transferable)) push(blockers, 'non-transferable', 'Token is non-transferable', 'it cannot be sold at all');
      if (balMutable) push(warnings, 'balance-mutable', 'Balances can be rewritten', 'an authority can change holder balances');
      if (closable) push(warnings, 'closable', 'Mint can be closed', null);
      if (gp.metadata_mutable && flag(gp.metadata_mutable.status)) {
        push(warnings, 'mutable-metadata', 'Mutable metadata', 'name/symbol/image can be changed later');
      }
    } else {
      const buyTax = num(gp.buy_tax);
      const sellTax = num(gp.sell_tax);
      flags.honeypot = flag(gp.is_honeypot);
      flags.buyTax = buyTax;
      flags.sellTax = sellTax;
      flags.isOpenSource = gp.is_open_source === undefined ? null : flag(gp.is_open_source);
      flags.isProxy = flag(gp.is_proxy);
      flags.isMintable = flag(gp.is_mintable);
      // Ownership renounced? GoPlus still reports what the bytecode CAN do, not
      // who can do it. Measured live 2026-12-05 on VIRTUAL (Base): hidden_owner
      // and owner_change_balance both "1" while owner_address is 0x000…0 — the
      // key is thrown away, so those powers have no holder. Reading capability as
      // intent called a real token DANGER, which would block a legitimate trade.
      // With no owner the flag is still shown, as a warning, never as a blocker.
      const ownerAddr = String(gp.owner_address || '').trim().toLowerCase();
      flags.ownerRenounced = /^0x0{40}$/.test(ownerAddr);
      flags.holderCount = num(gp.holder_count) ?? flags.holderCount;
      flags.lpUnlockedPct = lpUnlockedPct(gp.lp_holders);

      if (flags.honeypot) push(blockers, 'honeypot', 'Honeypot', 'buys are allowed, sells are blocked');
      if (flag(gp.cannot_sell_all)) push(blockers, 'cannot-sell-all', 'Cannot sell the whole balance', null);
      if (flag(gp.is_blacklisted)) push(blockers, 'blacklist', 'Contract can blacklist wallets', null);
      if (flags.isOpenSource === false) push(blockers, 'closed-source', 'Contract is not open source', 'its behaviour cannot be verified');
      if (flag(gp.hidden_owner)) {
        if (flags.ownerRenounced) push(warnings, 'hidden-owner', 'Owner is renounced', 'no key can use the owner powers — verified against a zero owner address');
        else push(blockers, 'hidden-owner', 'Hidden owner', 'the real owner is not the visible address');
      }
      if (flag(gp.can_take_back_ownership)) push(blockers, 'take-back-ownership', 'Ownership can be reclaimed', null);
      if (flag(gp.owner_change_balance)) {
        if (flags.ownerRenounced) push(warnings, 'owner-change-balance', 'Balance power is renounced', 'the owner slot is empty, so nothing can call it');
        else push(blockers, 'owner-change-balance', 'Owner can change balances', null);
      }
      if (flag(gp.selfdestruct)) push(blockers, 'selfdestruct', 'Contract can self-destruct', null);
      if (flag(gp.transfer_pausable)) push(blockers, 'pausable', 'Transfers can be paused', 'selling can be switched off');
      if (sellTax !== null && sellTax > 10) push(blockers, 'sell-tax', 'Sell tax ' + sellTax.toFixed(1) + '%', 'you lose that share on every exit');
      else if (sellTax !== null && sellTax > 5) push(warnings, 'sell-tax', 'Sell tax ' + sellTax.toFixed(1) + '%', null);
      if (buyTax !== null && buyTax > 10) push(blockers, 'buy-tax', 'Buy tax ' + buyTax.toFixed(1) + '%', null);
      else if (buyTax !== null && buyTax > 5) push(warnings, 'buy-tax', 'Buy tax ' + buyTax.toFixed(1) + '%', null);
      // LP-lock is a WARNING, never a blocker. Measured 2026-12-05: GoPlus
      // reports Uniswap-V3 positions as unlocked (they are NFTs, not a locked
      // LP token), so a live Base token with real liquidity — TOSHI — came back
      // "danger" on this alone. Calling a tradable token a honeypot is a false
      // alarm that would block a real trade, and a warning still tells the owner
      // that the exit depends on the deployer's goodwill.
      if (flags.lpUnlockedPct !== null && flags.lpUnlockedPct > 90) {
        push(warnings, 'lp-not-locked', 'Liquidity is mostly unlocked',
          (flags.lpUnlockedPct.toFixed(0) + '% of LP is not locked — the deployer can pull it'));
      }
      if (flags.isProxy) push(warnings, 'proxy', 'Upgradeable proxy contract', 'logic can be replaced after you buy');
      if (flags.isMintable) push(warnings, 'mintable', 'Supply can be increased', null);
      if (flag(gp.slippage_modifiable) || flag(gp.personal_slippage_modifiable)) {
        push(warnings, 'slippage-modifiable', 'Slippage/tax can be changed', null);
      }
      if (flag(gp.trading_cooldown)) push(warnings, 'trading-cooldown', 'Trading cooldown enforced', null);
      if (flags.holderCount !== null && flags.holderCount < 200) {
        push(warnings, 'few-holders', 'Only ' + flags.holderCount + ' holders', 'thin holder base');
      }
      if (flag(gp.honeypot_with_same_creator)) {
        push(warnings, 'serial-deployer', 'Creator has shipped a honeypot before', null);
      }
    }
  }

  // ---- verdict -----------------------------------------------------------
  const score = clamp(100 - blockers.length * 60 - warnings.length * 10, 0, 100);
  let verdict;
  if (!blockers.length && !warnings.length) {
    verdict = sources.length ? 'safe' : 'unknown';
  } else if (blockers.length) {
    verdict = 'danger';
  } else {
    verdict = 'caution';
  }

  let note;
  if (!sources.length) note = 'No safety source answered — treat as unknown and do not size into it.';
  else if (verdict === 'safe') note = 'No blocking risk found in the sources that answered. Not a promise — size as if it can still go to zero.';
  else if (verdict === 'caution') note = 'Risk flags found. Check them before buying; size tiny if you proceed.';
  else note = 'Blocking risk found. This contract can take the money and leave you unable to sell.';

  return {
    chain: chain || null,
    verdict,
    score,
    blockers,
    warnings,
    flags,
    sources,
    note,
  };
}

// ---- network: read both sources, then assess -----------------------------

async function readSolana(address) {
  const out = { rugcheck: null, goplus: null };
  const [rcRes, gpRes] = await Promise.allSettled([
    fetchJson(RUGCHECK + '/tokens/' + encodeURIComponent(address) + '/report'),
    fetchJson(GOPLUS + '/solana/token_security?contract_addresses=' + encodeURIComponent(address)),
  ]);
  if (rcRes.status === 'fulfilled' && rcRes.value && typeof rcRes.value === 'object') {
    out.rugcheck = rcRes.value;
  }
  if (gpRes.status === 'fulfilled' && gpRes.value && gpRes.value.result) {
    const first = Object.values(gpRes.value.result)[0];
    if (first && typeof first === 'object') out.goplus = first;
  }
  return out;
}

async function readEvm(chain, address) {
  const id = GOPLUS_CHAIN[chain];
  if (!id) return { rugcheck: null, goplus: null };
  const j = await fetchJson(GOPLUS + '/token_security/' + id + '?contract_addresses=' + encodeURIComponent(address));
  const first = j && j.result ? Object.values(j.result)[0] : null;
  return { rugcheck: null, goplus: first && typeof first === 'object' ? first : null };
}

/**
 * check(chain, address) → the same shape as assess(), plus `address`,
 * `checkedAt` and a `cached` flag. Never throws for an unknown chain: it
 * returns verdict 'unknown' with the reason, so the caller always gets a
 * verdict to show rather than an error page.
 */
async function check(chain, address, opts = {}) {
  const ch = String(chain || '').toLowerCase().trim();
  const addr = String(address || '').trim();
  if (!addr || addr.length < 8) {
    return { ...assess({ chain: ch }), address: addr || null, verdict: 'unknown', checkedAt: new Date().toISOString(), note: 'A token address is required.' };
  }

  const key = ch + ':' + addr;
  const now = Date.now();
  if (!opts.force) {
    const hit = _cache.get(key);
    if (hit && now - hit.at < CACHE_TTL_MS) return { ...hit.value, cached: true };
  }

  let raw;
  let readError = null;
  try {
    raw = isSolana(ch) ? await readSolana(addr) : await readEvm(ch, addr);
  } catch (e) {
    readError = String((e && e.message) || e).slice(0, 160);
    raw = { rugcheck: null, goplus: null };
  }

  const out = assess({ chain: ch, rugcheck: raw.rugcheck, goplus: raw.goplus });
  const value = {
    ...out,
    address: addr,
    checkedAt: new Date().toISOString(),
    cached: false,
    ...(readError ? { readError } : {}),
    ...(isSolana(ch) || GOPLUS_CHAIN[ch] ? {} : { note: 'No safety source covers chain "' + ch + '". Treat as unknown.' }),
  };
  if (!readError) _cache.set(key, { at: now, value });
  return value;
}

module.exports = {
  // pure, probe-tested:
  assess,
  topHolderPct,
  lpUnlockedPct,
  GOPLUS_CHAIN,
  isSolana,
  // network:
  check,
  clearCache: () => _cache.clear(),
};
