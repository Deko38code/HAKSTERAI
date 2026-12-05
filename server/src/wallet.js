'use strict';

const CHAINS = Object.freeze({
  ethereum: Object.freeze({ chainId: 1, hex: '0x1', name: 'Ethereum', rpc: 'https://ethereum-rpc.publicnode.com', native: 'ETH', explorer: 'https://etherscan.io' }),
  base: Object.freeze({ chainId: 8453, hex: '0x2105', name: 'Base', rpc: 'https://base-rpc.publicnode.com', native: 'ETH', explorer: 'https://basescan.org' }),
  bsc: Object.freeze({ chainId: 56, hex: '0x38', name: 'BNB Chain', rpc: 'https://bsc-rpc.publicnode.com', native: 'BNB', explorer: 'https://bscscan.com' }),
  arbitrum: Object.freeze({ chainId: 42161, hex: '0xa4b1', name: 'Arbitrum', rpc: 'https://arbitrum-one-rpc.publicnode.com', native: 'ETH', explorer: 'https://arbiscan.io' }),
  polygon: Object.freeze({ chainId: 137, hex: '0x89', name: 'Polygon', rpc: 'https://polygon-bor-rpc.publicnode.com', native: 'POL', explorer: 'https://polygonscan.com' })
});

function chains() {
  return Object.entries(CHAINS).map(([key, chain]) => ({ key, chainId: chain.chainId, hex: chain.hex, name: chain.name, native: chain.native, explorer: chain.explorer }));
}

function chainInfo(key) {
  if (!Object.prototype.hasOwnProperty.call(CHAINS, key)) throw new Error(`unknown chain: ${key}`);
  return CHAINS[key];
}

function normalizeAddress(addr) {
  if (typeof addr !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(addr)) throw new Error('invalid address');
  return addr.toLowerCase();
}

function formatUnits(rawBigIntOrHexString, decimals) {
  if (!Number.isInteger(decimals) || decimals < 0) throw new Error('invalid decimals');
  let value;
  if (typeof rawBigIntOrHexString === 'bigint') value = rawBigIntOrHexString;
  else if (typeof rawBigIntOrHexString === 'string' && /^(?:0x[0-9a-fA-F]+|[0-9]+)$/.test(rawBigIntOrHexString)) value = BigInt(rawBigIntOrHexString);
  else throw new Error('invalid amount');
  if (value < 0n) throw new Error('invalid amount');
  if (decimals === 0) return value.toString();
  const base = 10n ** BigInt(decimals);
  const whole = value / base;
  const remainder = value % base;
  if (remainder === 0n) return whole.toString();
  const fraction = remainder.toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${whole}.${fraction}`;
}

async function rpc(chainKey, method, params, opts = {}) {
  const chain = chainInfo(chainKey);
  const requestedTimeout = opts.timeoutMs === undefined ? 8000 : Number(opts.timeoutMs);
  if (!Number.isFinite(requestedTimeout) || requestedTimeout <= 0) throw new Error('invalid timeout');
  const timeoutMs = Math.min(requestedTimeout, 15000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(chain.rpc, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
    const body = await response.json();
    if (body && body.error) throw new Error(body.error.message || 'RPC error');
    if (!body || !Object.prototype.hasOwnProperty.call(body, 'result')) throw new Error('RPC response missing result');
    return body.result;
  } finally {
    clearTimeout(timer);
  }
}

async function nativeBalance(chainKey, address) {
  const normalized = normalizeAddress(address);
  const chain = chainInfo(chainKey);
  const result = await rpc(chainKey, 'eth_getBalance', [normalized, 'latest']);
  if (typeof result !== 'string' || !/^0x[0-9a-fA-F]+$/.test(result)) throw new Error('invalid balance result');
  const raw = BigInt(result).toString();
  return { symbol: chain.native, raw, formatted: formatUnits(BigInt(raw), 18) };
}

async function tokenBalances(chainKey, address, tokens) {
  const normalized = normalizeAddress(address);
  chainInfo(chainKey);
  if (!Array.isArray(tokens)) throw new Error('tokens must be an array');
  const output = [];
  for (const token of tokens.slice(0, 20)) {
    if (!token || typeof token !== 'object' || typeof token.symbol !== 'string' || !Number.isInteger(token.decimals) || token.decimals < 0) continue;
    // A caller-supplied symbol is echoed back in the JSON, so cap it: an unbounded
    // string would let one entry inflate the response (codex review, 2026-12-05).
    const symbol = token.symbol.trim().slice(0, 32);
    let tokenAddress;
    try {
      tokenAddress = normalizeAddress(token.address);
    } catch (_) {
      continue;
    }
    const data = `0x70a08231${'0'.repeat(24)}${normalized.slice(2)}`;
    try {
      const result = await rpc(chainKey, 'eth_call', [{ to: tokenAddress, data }, 'latest']);
      if (typeof result !== 'string' || !/^0x[0-9a-fA-F]+$/.test(result)) throw new Error('invalid token balance result');
      const raw = BigInt(result).toString();
      output.push({ address: tokenAddress, symbol, decimals: token.decimals, raw, formatted: formatUnits(BigInt(raw), token.decimals) });
    } catch (_) {
      output.push({ address: tokenAddress, symbol, decimals: token.decimals, raw: null, formatted: null, error: true });
    }
  }
  return output;
}

async function summary(chainKey, address, tokens) {
  const normalized = normalizeAddress(address);
  const chain = chainInfo(chainKey);
  const [native, tokenList] = await Promise.all([
    nativeBalance(chainKey, normalized),
    tokenBalances(chainKey, normalized, tokens)
  ]);
  return {
    at: new Date().toISOString(),
    chain: chainKey,
    chainId: chain.chainId,
    name: chain.name,
    native,
    tokens: tokenList,
    explorer: chain.explorer,
    address: normalized
  };
}

module.exports = { chains, chainInfo, normalizeAddress, formatUnits, rpc, nativeBalance, tokenBalances, summary };

if (require.main === module) {
  async function main() {
    try {
      const result = await summary(process.argv[2], process.argv[3], []);
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    }
  }
  main();
}
