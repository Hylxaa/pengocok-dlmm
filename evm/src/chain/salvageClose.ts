// Smart close for v4 positions whose token cannot leave the PoolManager (trap tokens such as
// DUCAT / POTATO on Robinhood): the normal close (BURN + TAKE_PAIR) reverts because the token
// refuses the transfer out, so the healthy leg (ETH / WETH / stable) is stuck with it.
// Salvage = BURN every rung + CLEAR_OR_TAKE(trap token, max) + TAKE(good token, open delta):
// the trap token's credit is forfeited inside the PoolManager and only the good leg leaves.
// Every route is simulated from the owner first; nothing is sent unless the simulation passes.
import {
  encodeAbiParameters,
  encodeFunctionData,
  type Address,
  type Hash,
  type Hex,
} from 'viem';
import { v4PositionManagerAbi } from './abis.js';
import { CHAINS, type SupportedChainId } from '../config.js';
import { getHotWalletAddress, getPublicClient, getWalletClient } from './clients.js';
import { getV4Position } from './v4.js';
import { getTokenPriceUsd } from '../price/dexscreener.js';

const ZERO = '0x0000000000000000000000000000000000000000';
const MAX_UINT256 = (1n << 256n) - 1n;
const BURN = 0x03;
const TAKE = 0x0e;
const TAKE_PAIR = 0x11;
const CLEAR_OR_TAKE = 0x13;

const hex = (ops: number[]): Hex => `0x${ops.map((o) => o.toString(16).padStart(2, '0')).join('')}` as Hex;
const burnParam = (tokenId: bigint) =>
  encodeAbiParameters(
    [{ type: 'uint256' }, { type: 'uint128' }, { type: 'uint128' }, { type: 'bytes' }],
    [tokenId, 0n, 0n, '0x'],
  );
const unlock = (actions: Hex, params: Hex[]) =>
  encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], [actions, params]);

/** N × BURN + TAKE_PAIR (the normal exit, used to detect whether salvage is needed). */
export function encodeNormalClose(tokenIds: bigint[], c0: Address, c1: Address, recipient: Address): Hex {
  return unlock(hex([...tokenIds.map(() => BURN), TAKE_PAIR]), [
    ...tokenIds.map(burnParam),
    encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }], [c0, c1, recipient]),
  ]);
}

/** N × BURN + CLEAR_OR_TAKE(forfeit, max) + TAKE(keep, recipient, open delta). */
export function encodeSalvageClose(tokenIds: bigint[], forfeit: Address, keep: Address, recipient: Address): Hex {
  return unlock(hex([...tokenIds.map(() => BURN), CLEAR_OR_TAKE, TAKE]), [
    ...tokenIds.map(burnParam),
    encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [forfeit, MAX_UINT256]),
    encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint256' }], [keep, recipient, 0n]),
  ]);
}

/** ETH / wrapped native / stables are the leg worth keeping. */
export function isGoodLeg(chainId: SupportedChainId, token: Address): boolean {
  const t = token.toLowerCase();
  const c = CHAINS[chainId];
  return t === ZERO || [c.wrapped, c.usdc, c.usdt, c.usdg].some((x) => !!x && x.toLowerCase() === t);
}

export type SalvageLeg = { token: Address; symbol: string; amountHuman: number; usd: number | null };
export type SalvagePlan =
  | { kind: 'normal' }
  | { kind: 'none'; reason: string }
  | { kind: 'salvage'; tokenIds: bigint[]; forfeit: SalvageLeg; keep: SalvageLeg };

type Live = NonNullable<Awaited<ReturnType<typeof getV4Position>>>;

/**
 * Decide how a v4 position (or ladder) can come out: normal close works, salvage works, or
 * neither. Read-only: eth_call only.
 */
export async function planV4Close(
  chainId: SupportedChainId,
  tokenIds: bigint[],
  opts: { owner?: Address; positions?: Live[] } = {},
): Promise<SalvagePlan> {
  const owner = opts.owner ?? getHotWalletAddress();
  const live = opts.positions ?? (await Promise.all(tokenIds.map((id) => getV4Position(chainId, id)))).filter(
    (p): p is Live => !!p && !!p.poolKey && p.liquidity > 0n,
  );
  if (!live.length) return { kind: 'none', reason: 'posisi gak ketemu / udah kosong' };
  tokenIds = live.map((p) => p.tokenId);
  const key = live[0]!.poolKey!;
  if (!live.every((p) => p.poolKey!.currency0.toLowerCase() === key.currency0.toLowerCase() && p.poolKey!.currency1.toLowerCase() === key.currency1.toLowerCase())) {
    return { kind: 'none', reason: 'rung beda pool' };
  }
  const c0 = key.currency0 as Address;
  const c1 = key.currency1 as Address;
  const client = getPublicClient(chainId);
  const posm = CHAINS[chainId].v4PositionManager;
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
  const sim = async (unlockData: Hex) => {
    try {
      await client.call({
        account: owner,
        to: posm,
        data: encodeFunctionData({ abi: v4PositionManagerAbi, functionName: 'modifyLiquidities', args: [unlockData, deadline] }),
      });
      return true;
    } catch {
      return false;
    }
  };

  if (await sim(encodeNormalClose(tokenIds, c0, c1, owner))) return { kind: 'normal' };

  // Keep the healthy leg first; only try the other way when neither side is a known good token.
  const order: [Address, Address][] = isGoodLeg(chainId, c1) && !isGoodLeg(chainId, c0)
    ? [[c0, c1]]
    : isGoodLeg(chainId, c0) && !isGoodLeg(chainId, c1)
      ? [[c1, c0]]
      : [[c0, c1], [c1, c0]];
  for (const [forfeit, keep] of order) {
    if (!(await sim(encodeSalvageClose(tokenIds, forfeit, keep, owner)))) continue;
    const is0 = (t: Address) => t.toLowerCase() === c0.toLowerCase();
    const leg = async (t: Address): Promise<SalvageLeg> => {
      const amountHuman = live.reduce((a, p) => a + (is0(t) ? p.amount0Human : p.amount1Human), 0);
      const symbol = is0(t) ? live[0]!.symbol0 : live[0]!.symbol1;
      const priceToken = t.toLowerCase() === ZERO ? CHAINS[chainId].wrapped : t;
      const px = await getTokenPriceUsd(chainId, priceToken).catch(() => null);
      return { token: t, symbol, amountHuman, usd: px != null ? px * amountHuman : null };
    };
    return { kind: 'salvage', tokenIds, forfeit: await leg(forfeit), keep: await leg(keep) };
  }
  return { kind: 'none', reason: 'close normal dan salvage sama-sama revert' };
}

/** Send the salvage close. Re-simulates with a fresh deadline right before sending. */
export async function executeV4Salvage(
  chainId: SupportedChainId,
  plan: Extract<SalvagePlan, { kind: 'salvage' }>,
): Promise<{ hash: Hash; gasUsed: bigint }> {
  const client = getPublicClient(chainId);
  const wallet = getWalletClient(chainId);
  const owner = getHotWalletAddress();
  const posm = CHAINS[chainId].v4PositionManager;
  const data = encodeSalvageClose(plan.tokenIds, plan.forfeit.token, plan.keep.token, owner);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
  await client.simulateContract({
    address: posm,
    abi: v4PositionManagerAbi,
    functionName: 'modifyLiquidities',
    args: [data, deadline],
    account: owner,
  });
  const hash = await wallet.writeContract({
    address: posm,
    abi: v4PositionManagerAbi,
    functionName: 'modifyLiquidities',
    args: [data, deadline],
    account: wallet.account!,
    chain: wallet.chain,
    gas: BigInt(300_000 + 250_000 * plan.tokenIds.length),
  });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`salvage close reverted (${hash})`);
  return { hash, gasUsed: receipt.gasUsed };
}
