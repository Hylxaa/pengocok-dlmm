// KyberSwap aggregator: best route across every DEX on the chain, used by the close zapout.
// Slippage is capped at 3% (300 bps) so a sandwich can never take more than that.
import { type Address, type Hash, type Hex } from 'viem';
import { txUrl, type SupportedChainId } from '../config.js';
import { erc20Abi } from './abis.js';
import { getHotWalletAddress, getPublicClient, getWalletClient } from './clients.js';

const API = 'https://aggregator-api.kyberswap.com';
const CLIENT_ID = 'pulse-lp';
/** Kyber's placeholder address for the chain's native coin (ETH / BNB). */
export const KYBER_NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE' as Address;
/** KyberSwap MetaAggregationRouterV2, same address on every chain Pulse uses. */
export const KYBER_ROUTER = '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5' as Address;
/** Hard ceiling: callers may ask for less, never more. */
export const MAX_ZAP_SLIPPAGE_BPS = 300;

const SLUG: Record<SupportedChainId, string> = {
  1: 'ethereum',
  56: 'bsc',
  8453: 'base',
  4663: 'robinhood',
};

export function kyberSlug(chainId: SupportedChainId): string {
  const s = SLUG[chainId];
  if (!s) throw new Error(`KyberSwap: chain ${chainId} not supported`);
  return s;
}

/** Slippage actually sent to Kyber: at most 3%, at least 0.1%. */
export function capSlippageBps(bps: number): number {
  if (!Number.isFinite(bps)) return MAX_ZAP_SLIPPAGE_BPS;
  return Math.min(MAX_ZAP_SLIPPAGE_BPS, Math.max(10, Math.round(bps)));
}

type RouteSummary = { amountIn: string; amountOut: string; [k: string]: unknown };

async function kyberFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { 'x-client-id': CLIENT_ID, 'content-type': 'application/json', ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => null)) as { code?: number; message?: string; data?: T } | null;
  if (!res.ok || !body || body.code !== 0 || !body.data) {
    throw new Error(`KyberSwap ${res.status}: ${body?.message || 'no route'}`);
  }
  return body.data;
}

export async function kyberQuote(
  chainId: SupportedChainId,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
): Promise<{ routeSummary: RouteSummary; routerAddress: Address }> {
  const q = new URLSearchParams({ tokenIn, tokenOut, amountIn: amountIn.toString(), gasInclude: 'true' });
  return kyberFetch(`${API}/${kyberSlug(chainId)}/api/v1/routes?${q}`);
}

/**
 * Swap `amountIn` of `tokenIn` to `tokenOut` through KyberSwap (tokenIn/out may be KYBER_NATIVE).
 * Approves the router for exactly `amountIn` when needed, then sends the built route.
 */
type BuiltRoute = { data: Hex; router: Address; value: bigint; amountOut: bigint };

/** One call: route + calldata (~2 s). The two-step routes → build path (~4 s) is the fallback. */
async function routeOnce(chainId: SupportedChainId, tokenIn: Address, tokenOut: Address, amountIn: bigint, slip: number, me: Address): Promise<BuiltRoute> {
  const q = new URLSearchParams({
    tokenIn,
    tokenOut,
    amountIn: amountIn.toString(),
    to: me,
    slippageTolerance: String(slip),
    clientData: JSON.stringify({ source: CLIENT_ID }),
  });
  const res = await fetch(`${API}/${kyberSlug(chainId)}/route/encode?${q}`, {
    headers: { 'x-client-id': CLIENT_ID },
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => null)) as
    | { encodedSwapData?: Hex; routerAddress?: Address; transactionValue?: string; outputAmount?: string }
    | null;
  if (!res.ok || !body?.encodedSwapData || !body.routerAddress || !body.outputAmount || body.outputAmount === '0') {
    throw new Error(`KyberSwap ${res.status}: no route`);
  }
  return { data: body.encodedSwapData, router: body.routerAddress, value: BigInt(body.transactionValue || '0'), amountOut: BigInt(body.outputAmount) };
}

async function routeTwoStep(chainId: SupportedChainId, tokenIn: Address, tokenOut: Address, amountIn: bigint, slip: number, me: Address): Promise<BuiltRoute> {
  const { routeSummary, routerAddress } = await kyberQuote(chainId, tokenIn, tokenOut, amountIn);
  const built = await kyberFetch<{ data: Hex; routerAddress: Address; transactionValue: string; amountOut: string }>(
    `${API}/${kyberSlug(chainId)}/api/v1/route/build`,
    {
      method: 'POST',
      body: JSON.stringify({
        routeSummary,
        sender: me,
        recipient: me,
        slippageTolerance: slip,
        deadline: Math.floor(Date.now() / 1000) + 600,
        source: CLIENT_ID,
      }),
    },
  );
  return {
    data: built.data,
    router: (built.routerAddress || routerAddress) as Address,
    value: BigInt(built.transactionValue || '0'),
    amountOut: BigInt(built.amountOut || routeSummary.amountOut),
  };
}

export async function kyberRoute(chainId: SupportedChainId, tokenIn: Address, tokenOut: Address, amountIn: bigint, slip: number, me: Address): Promise<BuiltRoute> {
  try {
    return await routeOnce(chainId, tokenIn, tokenOut, amountIn, slip, me);
  } catch (e) {
    console.warn('[kyber] encode failed, two-step route:', e instanceof Error ? e.message.slice(0, 120) : e);
    return routeTwoStep(chainId, tokenIn, tokenOut, amountIn, slip, me);
  }
}

/**
 * Swap `amountIn` of `tokenIn` to `tokenOut` through KyberSwap (tokenIn/out may be KYBER_NATIVE).
 * Fast path: the route request and the router approval run at the same time, receipts are
 * polled every 250 ms on Robinhood (clients.ts POLL_MS).
 */
export async function kyberSwap(
  chainId: SupportedChainId,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  slippageBps = MAX_ZAP_SLIPPAGE_BPS,
): Promise<{ hash: Hash; txLink: string; amountOut: bigint; minOut: bigint }> {
  if (amountIn <= 0n) throw new Error('KyberSwap: amountIn is 0');
  const slip = capSlippageBps(slippageBps);
  const me = getHotWalletAddress();
  const client = getPublicClient(chainId);
  const wallet = getWalletClient(chainId);
  const isNative = tokenIn.toLowerCase() === KYBER_NATIVE.toLowerCase();

  const allowanceOf = async (spender: Address) =>
    (await client.readContract({ address: tokenIn, abi: erc20Abi, functionName: 'allowance', args: [me, spender] })) as bigint;
  const approve = async (spender: Address) => {
    if (isNative || (await allowanceOf(spender)) >= amountIn) return;
    const ah = await wallet.writeContract({
      address: tokenIn,
      abi: erc20Abi,
      functionName: 'approve',
      args: [spender, amountIn],
      account: wallet.account,
      chain: wallet.chain,
    });
    await client.waitForTransactionReceipt({ hash: ah });
    // Reads and gas estimates rotate over several RPCs: one that is a block behind still sees the
    // old allowance and the router reverts "Call failed". Wait until the approval is visible.
    await waitAllowance(() => allowanceOf(spender), amountIn);
  };

  // Route + approval in parallel: the router address is fixed, so the approval does not wait for
  // the ~2 s route request. A different router from the API is approved after, as before.
  const [routeRes, approveRes] = await Promise.allSettled([
    kyberRoute(chainId, tokenIn, tokenOut, amountIn, slip, me),
    approve(KYBER_ROUTER),
  ]);
  if (routeRes.status === 'rejected') throw routeRes.reason;
  let built = routeRes.value;
  if (approveRes.status === 'rejected') throw approveRes.reason;
  if (built.router.toLowerCase() !== KYBER_ROUTER.toLowerCase()) await approve(built.router);

  const send = () =>
    wallet.sendTransaction({ account: wallet.account, chain: wallet.chain, to: built.router, data: built.data, value: built.value });

  let hash: Hash;
  try {
    hash = await send();
  } catch (e) {
    // Failed before broadcast (gas estimate on a lagging RPC): nothing was spent, so one fresh
    // route + send is safe. A tx that reverts on chain is never retried (see below).
    if (!isPreSendRevert(e)) throw e;
    await new Promise((r) => setTimeout(r, 400));
    built = await kyberRoute(chainId, tokenIn, tokenOut, amountIn, slip, me);
    if (!isNative && (await allowanceOf(built.router)) < amountIn) throw e;
    hash = await send();
  }
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`KyberSwap swap reverted: ${txUrl(chainId, hash)}`);
  return { hash, txLink: txUrl(chainId, hash), amountOut: built.amountOut, minOut: (built.amountOut * BigInt(10_000 - slip)) / 10_000n };
}

/** Poll until `read()` reports at least `need` (up to ~10s), so the next call sees the approval. */
export async function waitAllowance(read: () => Promise<bigint>, need: bigint, tries = 50, gapMs = 200): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if ((await read().catch(() => 0n)) >= need) return true;
    await new Promise((r) => setTimeout(r, gapMs));
  }
  return false;
}

/** A revert raised while estimating / sending (no tx hash yet), not a mined failed tx. */
export function isPreSendRevert(e: unknown): boolean {
  const m = e instanceof Error ? e.message : String(e);
  return /execution reverted|call failed|estimateGas|gas required exceeds/i.test(m) && !/swap reverted: https?:/i.test(m);
}
