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
  const router = (built.routerAddress || routerAddress) as Address;
  const client = getPublicClient(chainId);
  const wallet = getWalletClient(chainId);

  if (tokenIn.toLowerCase() !== KYBER_NATIVE.toLowerCase()) {
    const allowance = (await client.readContract({
      address: tokenIn,
      abi: erc20Abi,
      functionName: 'allowance',
      args: [me, router],
    })) as bigint;
    if (allowance < amountIn) {
      const ah = await wallet.writeContract({
        address: tokenIn,
        abi: erc20Abi,
        functionName: 'approve',
        args: [router, amountIn],
        account: wallet.account,
        chain: wallet.chain,
      });
      await client.waitForTransactionReceipt({ hash: ah });
    }
  }

  const hash = await wallet.sendTransaction({
    account: wallet.account,
    chain: wallet.chain,
    to: router,
    data: built.data,
    value: BigInt(built.transactionValue || '0'),
  });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`KyberSwap swap reverted: ${txUrl(chainId, hash)}`);
  const amountOut = BigInt(built.amountOut || routeSummary.amountOut);
  return { hash, txLink: txUrl(chainId, hash), amountOut, minOut: (amountOut * BigInt(10_000 - slip)) / 10_000n };
}
