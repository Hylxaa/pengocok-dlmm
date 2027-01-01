// Which EVM chain does a pasted CA / pool belong to?
// 1. DexScreener (one request covers every chain): token CA -> chains it trades on, v3 pool
//    address -> its chain. Chains are ranked by summed liquidity.
// 2. On-chain fallback for fresh tokens and v4 poolIds DexScreener does not know yet: probe
//    every chain in parallel (bytecode for a token, StateView slot0 for a v4 poolId).
import type { Address, Hex } from 'viem';
import { CHAINS, SUPPORTED_CHAIN_IDS, type SupportedChainId } from '../config.js';
import { getPublicClient } from './clients.js';

export type ChainHit = { chainId: SupportedChainId; liquidityUsd: number };

const DS_TIMEOUT_MS = 4000;
const PROBE_TIMEOUT_MS = 4000;

const slotAbi = [
  {
    type: 'function',
    name: 'getSlot0',
    stateMutability: 'view',
    inputs: [{ name: 'poolId', type: 'bytes32' }],
    outputs: [
      { name: 'sqrtPriceX96', type: 'uint160' },
      { name: 'tick', type: 'int24' },
      { name: 'protocolFee', type: 'uint24' },
      { name: 'lpFee', type: 'uint24' },
    ],
  },
] as const;

export function chainIdFromSlug(slug: string): SupportedChainId | null {
  for (const id of SUPPORTED_CHAIN_IDS) {
    if (CHAINS[id].dexscreenerSlug === slug) return id;
  }
  return null;
}

type DsPair = { chainId: string; pairAddress?: string; liquidity?: { usd?: number } };

/** Sum liquidity per supported chain, highest first. */
export function rankChains(pairs: readonly DsPair[], pairAddress?: string): ChainHit[] {
  const want = pairAddress?.toLowerCase();
  const by = new Map<SupportedChainId, number>();
  for (const p of pairs) {
    const id = chainIdFromSlug(p.chainId);
    if (id == null) continue;
    if (want && p.pairAddress?.toLowerCase() !== want) continue;
    by.set(id, (by.get(id) ?? 0) + (p.liquidity?.usd ?? 0));
  }
  return [...by.entries()]
    .map(([chainId, liquidityUsd]) => ({ chainId, liquidityUsd }))
    .sort((a, b) => b.liquidityUsd - a.liquidityUsd);
}

async function fetchJson(url: string, fetchImpl: typeof fetch): Promise<unknown> {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(DS_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`DexScreener ${res.status}`);
  return res.json();
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<null>((r) => { t = setTimeout(() => r(null), ms); })]);
  } catch {
    return null;
  } finally {
    if (t) clearTimeout(t);
  }
}

async function probeCode(chainId: SupportedChainId, addr: Address): Promise<boolean> {
  const code = await withTimeout(getPublicClient(chainId).getCode({ address: addr }), PROBE_TIMEOUT_MS);
  return Boolean(code && code !== '0x');
}

async function probeV4Pool(chainId: SupportedChainId, poolId: Hex): Promise<boolean> {
  const slot = await withTimeout(
    getPublicClient(chainId).readContract({
      address: CHAINS[chainId].v4StateView,
      abi: slotAbi,
      functionName: 'getSlot0',
      args: [poolId],
    }),
    PROBE_TIMEOUT_MS,
  );
  return Boolean(slot && (slot[0] as bigint) > 0n);
}

export type DetectDeps = {
  fetchImpl?: typeof fetch;
  probeCode?: (chainId: SupportedChainId, addr: Address) => Promise<boolean>;
  probeV4Pool?: (chainId: SupportedChainId, poolId: Hex) => Promise<boolean>;
};

/** Chains the pasted 0x text lives on, best first. Empty = not found anywhere. */
export async function detectChains(raw: string, deps: DetectDeps = {}): Promise<ChainHit[]> {
  const text = raw.trim();
  const fetchImpl = deps.fetchImpl ?? fetch;
  const isPoolId = /^0x[a-fA-F0-9]{64}$/.test(text);
  const isAddr = /^0x[a-fA-F0-9]{40}$/.test(text);
  if (!isPoolId && !isAddr) return [];

  let hits: ChainHit[] = [];
  try {
    if (isAddr) {
      const tok = (await fetchJson(`https://api.dexscreener.com/latest/dex/tokens/${text}`, fetchImpl)) as {
        pairs?: DsPair[] | null;
      };
      hits = rankChains(tok.pairs ?? []);
    }
    if (!hits.length && isAddr) {
      // v3 pool address pasted directly. A 64-hex paste is never sent to DexScreener: it could
      // be a private key pasted by mistake, so a v4 poolId is checked on our own RPC only.
      const s = (await fetchJson(`https://api.dexscreener.com/latest/dex/search?q=${text}`, fetchImpl)) as {
        pairs?: DsPair[] | null;
      };
      hits = rankChains(s.pairs ?? [], text);
    }
  } catch {
    hits = [];
  }
  if (hits.length) return hits;

  const probe = isPoolId
    ? (id: SupportedChainId) => (deps.probeV4Pool ?? probeV4Pool)(id, text as Hex)
    : (id: SupportedChainId) => (deps.probeCode ?? probeCode)(id, text as Address);
  const found = await Promise.all(SUPPORTED_CHAIN_IDS.map(async (id) => ((await probe(id)) ? id : null)));
  return found.filter((id): id is SupportedChainId => id != null).map((chainId) => ({ chainId, liquidityUsd: 0 }));
}
