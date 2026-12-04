'use strict';

/**
 * coinIds — one canonical coin id across both market sources.
 *
 * CoinGecko is the primary source. When it rate-limits (429 — both boxes share
 * one public IP) coinBots falls back to CoinPaprika, whose ids are
 * `<symbol>-<slug>`. The old code assumed the slug always equals CoinGecko's id.
 * It does not: 17 of the top 100 diverge (measured 2026-12-05), so every 429
 * recorded the same coin under a second id and split its price series in two —
 * a top-5 asset like BNB ended up with roughly half its samples per id.
 *
 * This maps the known divergences onto the CoinGecko id. Two key spaces, on
 * purpose:
 *   PAPRIKA_FULL  — keyed by the full CoinPaprika ticker id (unambiguous), used
 *                   on the write path before the slug is sliced.
 *   LEGACY_SLICED — the slugs our own history already recorded from the fallback,
 *                   used on the read path so the split heals instead of living on.
 *
 * Nothing here is a guess: an id not in either map is returned unchanged.
 */

// Full CoinPaprika id -> CoinGecko id (write path).
const PAPRIKA_FULL = {
  'bnb-binance-coin': 'binancecoin',
  'xrp-xrp': 'ripple',
  'near-near-protocol': 'near',
  'avax-avalanche': 'avalanche-2',
  'usd1-usd1': 'usd1-wlfi',
  'cro-cryptocom-chain': 'crypto-com-chain',
  'qnt-quant': 'quant-network',
  'aave-new': 'aave',
  'ondo-ondo': 'ondo-finance',
  'rain-rain-protocol': 'rain',
  'pump-pumpfun': 'pump-fun',
  'wld-worldcoin': 'worldcoin-wld',
  'night-midnight2': 'midnight-3',
  'jup-jupiter-exchange-token': 'jupiter-exchange-solana',
  'kcs-kucoin-token': 'kucoin-shares',
  'aster-aster': 'aster-2',
  'tusd-trueusd': 'true-usd',
};

// Sliced slug already present in our recorded history (read path).
const LEGACY_SLICED = {
  'binance-coin': 'binancecoin',
  'xrp': 'ripple',
  'near-protocol': 'near',
  'avalanche': 'avalanche-2',
  'usd1': 'usd1-wlfi',
  'cryptocom-chain': 'crypto-com-chain',
  'quant': 'quant-network',
  'new': 'aave',
  'ondo': 'ondo-finance',
  'rain-protocol': 'rain',
  'pumpfun': 'pump-fun',
  'worldcoin': 'worldcoin-wld',
  'midnight2': 'midnight-3',
  'jupiter-exchange-token': 'jupiter-exchange-solana',
  'kucoin-token': 'kucoin-shares',
  'aster': 'aster-2',
  'trueusd': 'true-usd',
};

/** Resolve a CoinPaprika ticker to its CoinGecko id. `sliced` is the fallback. */
function fromPaprika(fullId, sliced) {
  if (typeof fullId === 'string' && PAPRIKA_FULL[fullId]) return PAPRIKA_FULL[fullId];
  if (typeof sliced === 'string' && LEGACY_SLICED[sliced]) return LEGACY_SLICED[sliced];
  return sliced;
}

/** Normalise an already-recorded id (heals a history written before this map). */
function canonical(id) {
  return (typeof id === 'string' && LEGACY_SLICED[id]) || id;
}

// 1:1 wrapped representations of an asset the tracker already holds (WBTC,
// cbBTC, WETH, wstETH). They add no signal, crowd real movers out of the top-N,
// and make the desk print the same call twice.
const WRAPPED_IDS = [
  'wrapped-bitcoin', 'coinbase-wrapped-btc', 'wrapped-beacon-eth',
  'wrapped-liquid-staked-ether-20', 'weth', 'wrapped-eeth',
];

module.exports = { fromPaprika, canonical, WRAPPED_IDS, PAPRIKA_FULL, LEGACY_SLICED };
