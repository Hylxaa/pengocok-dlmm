// Last swap per pool, read straight from chain logs (no indexer).
// v3 / PancakeSwap: Swap events on the pool address. v4: Swap events on the PoolManager with
// the poolId as topic1. Searched newest-first in growing windows (5 min, 1 h, 1 day) so a busy
// pool is answered from a tiny window and only quiet pools pay for a wide one.
// Uses dedicated public log RPCs: the configured Alchemy keys are capped or limited to 10-block
// eth_getLogs, and mainnet.base.org refuses eth_getLogs.
import { CHAINS, type SupportedChainId } from '../config.js';
import type { ListedPool } from './pools.js';

const SWAP_V3 = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';
const SWAP_PCS = '0x19b47279256b2a23a1665c810c8d55a1758940ee09377d4f8d26497a3577dc83';
const SWAP_V4 = '0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f';

type LogChain = { rpc: string; blockSec: number; maxBack: number; maxRange: number };

/** Measured 2026-12-31: block times and how far back each public node serves logs. */
export const LOG_RPC: Partial<Record<number, LogChain>> = {
  4663: { rpc: 'https://rpc.mainnet.chain.robinhood.com', blockSec: 0.134, maxBack: 700_000, maxRange: 700_000 },
  8453: { rpc: 'https://base-rpc.publicnode.com', blockSec: 2, maxBack: 49_000, maxRange: 49_000 },
  56: { rpc: 'https://bsc-rpc.publicnode.com', blockSec: 0.45, maxBack: 8_000, maxRange: 8_000 },
  1: { rpc: 'https://ethereum-rpc.publicnode.com', blockSec: 12, maxBack: 8_000, maxRange: 8_000 },
};

const WINDOWS_SEC = [300, 3600, 86_400];
const CALL_TIMEOUT_MS = 2500;

type RawLog = { address: string; topics: string[]; blockNumber: string; blockTimestamp?: string };

async function rpc<T>(url: string, method: string, params: unknown[], fetchImpl: typeof fetch): Promise<T> {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  const j = (await res.json()) as { result?: T; error?: { message?: string } };
  if (j.error || j.result === undefined) throw new Error(j.error?.message ?? 'rpc error');
  return j.result;
}

const hex = (n: number) => `0x${Math.max(0, Math.floor(n)).toString(16)}`;

/** Key of a pool inside one chain's log space. */
export function poolLogKey(p: Pick<ListedPool, 'protocol' | 'poolAddress' | 'poolId'>): string {
  return (p.protocol === 'v4' ? (p.poolId ?? p.poolAddress) : p.poolAddress).toLowerCase();
}

/**
 * unix seconds of the last swap per pool (poolLogKey -> sec). Pools with no swap inside the
 * widest window the node serves are left out (unknown / quiet).
 */
export async function lastSwapTimes(
  chainId: SupportedChainId,
  pools: readonly ListedPool[],
  fetchImpl: typeof fetch = fetch,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const cfg = LOG_RPC[chainId];
  if (!cfg || !pools.length) return out;
  const tip = parseInt(await rpc<string>(cfg.rpc, 'eth_blockNumber', [], fetchImpl), 16);
  const nowSec = Date.now() / 1000;
  const pm = CHAINS[chainId].v4PoolManager.toLowerCase();
  let pending = pools.slice();
  let from = tip + 1;

  for (const win of WINDOWS_SEC) {
    if (!pending.length) break;
    const back = Math.min(cfg.maxBack, Math.ceil(win / cfg.blockSec));
    const lo = Math.max(0, tip - back);
    if (lo >= from) continue;
    const v3 = pending.filter((p) => p.protocol !== 'v4');
    const v4 = pending.filter((p) => p.protocol === 'v4');
    const queries: Promise<RawLog[]>[] = [];
    if (v3.length) {
      queries.push(rpc<RawLog[]>(cfg.rpc, 'eth_getLogs', [{
        address: v3.map((p) => p.poolAddress),
        fromBlock: hex(lo), toBlock: hex(from - 1),
        topics: [[SWAP_V3, SWAP_PCS]],
      }], fetchImpl));
    }
    if (v4.length) {
      queries.push(rpc<RawLog[]>(cfg.rpc, 'eth_getLogs', [{
        address: pm,
        fromBlock: hex(lo), toBlock: hex(from - 1),
        topics: [SWAP_V4, v4.map((p) => poolLogKey(p))],
      }], fetchImpl));
    }
    const results = await Promise.allSettled(queries);
    const newest = new Map<string, RawLog>();
    for (const r of results) {
      if (r.status !== 'fulfilled') continue;
      for (const log of r.value) {
        const key = (log.address.toLowerCase() === pm ? log.topics[1] : log.address)?.toLowerCase();
        if (!key) continue;
        const prev = newest.get(key);
        if (!prev || parseInt(log.blockNumber, 16) > parseInt(prev.blockNumber, 16)) newest.set(key, log);
      }
    }
    for (const [key, log] of newest) {
      const bn = parseInt(log.blockNumber, 16);
      const ts = log.blockTimestamp ? parseInt(log.blockTimestamp, 16) : nowSec - (tip - bn) * cfg.blockSec;
      out.set(key, ts);
    }
    pending = pending.filter((p) => !out.has(poolLogKey(p)));
    from = lo;
    if (back >= cfg.maxBack) break;
  }
  return out;
}

/** Fill `lastSwapAt` on each pool; never throws, never waits longer than `capMs`. */
export async function attachLastSwaps(
  chainId: SupportedChainId,
  pools: ListedPool[],
  capMs = 2500,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const times = await Promise.race([
      lastSwapTimes(chainId, pools),
      new Promise<null>((r) => { timer = setTimeout(() => r(null), capMs); }),
    ]);
    if (!times) return;
    for (const p of pools) p.lastSwapAt = times.get(poolLogKey(p)) ?? null;
  } catch (e) {
    console.warn('[activity]', e instanceof Error ? e.message : e);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
