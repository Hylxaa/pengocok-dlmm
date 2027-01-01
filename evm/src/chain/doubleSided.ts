// Double-sided LP: one position straddling the live price, funded with the token the wallet
// already holds plus the quote (ETH/WETH/stable) the range needs. The token amount is the
// input; the quote amount follows from the token's value at the live pool price.
import { decodeEventLog, type Address, type Hash, type Hex } from 'viem';
import {
  CHAINS,
  resolveV3Contracts,
  txUrl,
  type DexId,
  type SupportedChainId,
} from '../config.js';
import { npmAbi, v4PositionManagerAbi } from './abis.js';
import { getHotWalletAddress, getPublicClient, getWalletClient } from './clients.js';
import { loadPool } from './pools.js';
import {
  Ether,
  Pool,
  Position,
  Token,
  TickMath,
  V4Pool,
  V4Position,
  nearestUsableTick,
} from './uniswap.js';
import { getTokenBalance, getTokenMeta, humanToRaw, parsePercentOfBalance, type SizeMode } from './tokens.js';
import { ensureWrappedBalance, getNativeBalance, getWrappableNative, isWrappedNative } from './wrap.js';
import type { V4PoolKey } from './v4.js';

const ZERO = '0x0000000000000000000000000000000000000000';
const LN_TICK = Math.log(1.0001);

export type DoubleSidedParams = {
  chainId: SupportedChainId;
  protocol: 'v3' | 'v4';
  dex?: DexId;
  /** v3 pool address or v4 poolId */
  poolAddress: string;
  poolKey?: V4PoolKey;
  memeToken: Address;
  /** ±% around the token price; 100 = full range */
  rangePercent: number;
  sizeMode: SizeMode;
  balancePercent: number;
  fixedAmountHuman: number;
};

export type DoubleSidedPlan = {
  protocol: 'v3' | 'v4';
  tickLower: number;
  tickUpper: number;
  currentTick: number;
  liquidity: bigint;
  memeIs0: boolean;
  memeToken: Address;
  memeSymbol: string;
  memeDecimals: number;
  memeBalance: bigint;
  memeAmount: bigint;
  /** ERC-20 used to hold the quote (WETH when the pool's quote is native ETH) */
  quoteToken: Address;
  quoteSymbol: string;
  quoteDecimals: number;
  quoteIsNative: boolean;
  /** quote the position needs at the live price */
  quoteAmount: bigint;
  token0: Address;
  token1: Address;
  decimals0: number;
  decimals1: number;
  symbol0: string;
  symbol1: string;
  fee: number;
};

/** Ticks for ±pct of the token price around the live tick (full range at 100). */
export function doubleSidedTicks(
  tick: number,
  spacing: number,
  pct: number,
  memeIs0: boolean,
): { tickLower: number; tickUpper: number } {
  const minT = nearestUsableTick(TickMath.MIN_TICK, spacing);
  const maxT = nearestUsableTick(TickMath.MAX_TICK, spacing);
  if (pct >= 100) return { tickLower: minT, tickUpper: maxT };
  if (!(pct > 0)) throw new Error('Range must be above 0%');
  // Same distance in log-price both ways (like DLMM: as many bins below as above), so the
  // token and the quote go in at the same value. Upper edge = +pct, lower = price/(1+pct).
  void memeIs0;
  const below = Math.log(1 + pct / 100) / LN_TICK;
  const above = below;
  const tickLower = Math.max(minT, Math.floor((tick - below) / spacing) * spacing);
  const tickUpper = Math.min(maxT, Math.ceil((tick + above) / spacing) * spacing);
  if (!(tickLower <= tick && tick < tickUpper)) throw new Error('Range does not contain the live price');
  return { tickLower, tickUpper };
}

export async function planDoubleSided(p: DoubleSidedParams): Promise<DoubleSidedPlan> {
  const wrapped = CHAINS[p.chainId].wrapped;
  const meme = p.memeToken.toLowerCase();
  let tick: number;
  let spacing: number;
  let fee: number;
  let c0: Address;
  let c1: Address;
  let makePosition: (amountMeme: bigint, memeIs0: boolean, lo: number, hi: number) => { liquidity: bigint; quote: bigint };
  const memeMeta = await getTokenMeta(p.chainId, p.memeToken);

  if (p.protocol === 'v4') {
    if (!p.poolKey) throw new Error('v4 pool key missing — paste the pool again');
    const { loadV4Pool } = await import('./v4.js');
    const pool = await loadV4Pool(p.chainId, p.poolKey);
    tick = pool.tick;
    spacing = pool.tickSpacing;
    fee = pool.fee;
    c0 = p.poolKey.currency0;
    c1 = p.poolKey.currency1;
    const cur = (addr: Address, meta: { decimals: number; symbol: string }) =>
      addr.toLowerCase() === ZERO
        ? Ether.onChain(p.chainId)
        : new Token(p.chainId, addr, meta.decimals, meta.symbol);
    const sdkPool = new V4Pool(
      cur(c0, pool.token0),
      cur(c1, pool.token1),
      pool.fee,
      pool.tickSpacing,
      p.poolKey.hooks,
      pool.sqrtPriceX96.toString(),
      pool.liquidity.toString(),
      pool.tick,
    );
    makePosition = (amt, is0, lo, hi) => {
      const pos = is0
        ? V4Position.fromAmount0({ pool: sdkPool, tickLower: lo, tickUpper: hi, amount0: amt.toString(), useFullPrecision: true })
        : V4Position.fromAmount1({ pool: sdkPool, tickLower: lo, tickUpper: hi, amount1: amt.toString() });
      // 0.01% under the max so rounding in mintAmounts never asks for more token than given
      const liquidity = (BigInt(pos.liquidity.toString()) * 9999n) / 10000n;
      const m = new V4Position({ pool: sdkPool, liquidity: liquidity.toString(), tickLower: lo, tickUpper: hi }).mintAmounts;
      return { liquidity, quote: BigInt((is0 ? m.amount1 : m.amount0).toString()) };
    };
  } else {
    const pool = await loadPool(p.chainId, p.poolAddress as Address);
    tick = pool.tick;
    spacing = pool.tickSpacing;
    fee = pool.fee;
    c0 = pool.token0.address;
    c1 = pool.token1.address;
    const sdkPool = new Pool(
      new Token(p.chainId, c0, pool.token0.decimals, pool.token0.symbol),
      new Token(p.chainId, c1, pool.token1.decimals, pool.token1.symbol),
      pool.fee,
      pool.sqrtPriceX96.toString(),
      pool.liquidity.toString(),
      pool.tick,
    );
    makePosition = (amt, is0, lo, hi) => {
      const pos = is0
        ? Position.fromAmount0({ pool: sdkPool, tickLower: lo, tickUpper: hi, amount0: amt.toString(), useFullPrecision: true })
        : Position.fromAmount1({ pool: sdkPool, tickLower: lo, tickUpper: hi, amount1: amt.toString() });
      const liquidity = (BigInt(pos.liquidity.toString()) * 9999n) / 10000n;
      const m = new Position({ pool: sdkPool, liquidity: liquidity.toString(), tickLower: lo, tickUpper: hi }).mintAmounts;
      return { liquidity, quote: BigInt((is0 ? m.amount1 : m.amount0).toString()) };
    };
  }

  const memeIs0 = c0.toLowerCase() === meme;
  if (!memeIs0 && c1.toLowerCase() !== meme) throw new Error('Token is not in this pool');
  const quoteCur = memeIs0 ? c1 : c0;
  const quoteIsNative = quoteCur.toLowerCase() === ZERO;
  const quoteToken = quoteIsNative ? wrapped : quoteCur;
  const quoteMeta = await getTokenMeta(p.chainId, quoteToken);

  const memeBalance = await getTokenBalance(p.chainId, p.memeToken);
  if (memeBalance <= 0n) throw new Error(`Wallet has 0 ${memeMeta.symbol}`);
  let memeAmount: bigint;
  if (p.sizeMode === 'fixed') {
    memeAmount = humanToRaw(p.fixedAmountHuman, memeMeta.decimals);
    if (memeAmount > memeBalance) {
      throw new Error(`Need ${p.fixedAmountHuman} ${memeMeta.symbol}, wallet has less`);
    }
  } else {
    memeAmount = parsePercentOfBalance(memeBalance, p.balancePercent);
  }
  if (memeAmount <= 0n) throw new Error('Token amount is 0');

  const { tickLower, tickUpper } = doubleSidedTicks(tick, spacing, p.rangePercent, memeIs0);
  const { liquidity, quote } = makePosition(memeAmount, memeIs0, tickLower, tickUpper);
  if (liquidity <= 0n) throw new Error('Computed liquidity is 0 — amount too small');

  const meta0 = memeIs0 ? memeMeta : quoteMeta;
  const meta1 = memeIs0 ? quoteMeta : memeMeta;
  return {
    protocol: p.protocol,
    tickLower,
    tickUpper,
    currentTick: tick,
    liquidity,
    memeIs0,
    memeToken: p.memeToken,
    memeSymbol: memeMeta.symbol,
    memeDecimals: memeMeta.decimals,
    memeBalance,
    memeAmount,
    quoteToken,
    quoteSymbol: quoteIsNative ? CHAINS[p.chainId].nativeSymbol : quoteMeta.symbol,
    quoteDecimals: quoteMeta.decimals,
    quoteIsNative,
    quoteAmount: quote,
    token0: (c0.toLowerCase() === ZERO ? wrapped : c0) as Address,
    token1: (c1.toLowerCase() === ZERO ? wrapped : c1) as Address,
    decimals0: meta0.decimals,
    decimals1: meta1.decimals,
    symbol0: c0.toLowerCase() === ZERO ? CHAINS[p.chainId].nativeSymbol : meta0.symbol,
    symbol1: c1.toLowerCase() === ZERO ? CHAINS[p.chainId].nativeSymbol : meta1.symbol,
    fee,
  };
}

/** Quote (ETH/WETH/stable) the wallet can put in right now. */
export async function availableQuote(chainId: SupportedChainId, plan: DoubleSidedPlan): Promise<bigint> {
  if (plan.quoteIsNative) {
    const [nat, weth] = await Promise.all([getWrappableNative(chainId), getTokenBalance(chainId, CHAINS[chainId].wrapped)]);
    return nat + weth;
  }
  const bal = await getTokenBalance(chainId, plan.quoteToken);
  return isWrappedNative(chainId, plan.quoteToken) ? bal + (await getWrappableNative(chainId)) : bal;
}

export type DoubleSidedResult = DoubleSidedPlan & {
  hash: Hash;
  txLink: string;
  tokenId: bigint;
  poolAddress: string;
  poolId?: Hex;
  dex: DexId;
};

export async function mintDoubleSided(
  p: DoubleSidedParams & { autoSwapStable?: boolean },
): Promise<DoubleSidedResult> {
  let plan = await planDoubleSided(p);
  const chainId = p.chainId;
  const wrapped = CHAINS[chainId].wrapped;
  const client = getPublicClient(chainId);
  const wallet = getWalletClient(chainId);
  const recipient = getHotWalletAddress();
  // 0.5% headroom on the quote for price ticks between plan and inclusion; unused is refunded
  const quoteMax = (q: bigint) => q + q / 200n + 1n;

  // ── fund the quote side ──
  const need = quoteMax(plan.quoteAmount);
  if (plan.quoteIsNative) {
    const nat = await getNativeBalance(chainId);
    const { GAS_RESERVE_WEI, unwrapNative } = await import('./wrap.js');
    const free = nat > GAS_RESERVE_WEI[chainId] ? nat - GAS_RESERVE_WEI[chainId] : 0n;
    if (free < need) {
      const weth = await getTokenBalance(chainId, wrapped);
      if (weth < need - free) throw new Error(`Butuh ${fmt(need, 18)} ${plan.quoteSymbol}, saldo kurang`);
      await unwrapNative(chainId, need - free);
    }
  } else if (isWrappedNative(chainId, plan.quoteToken)) {
    await ensureWrappedBalance(chainId, plan.quoteToken, need);
  } else {
    const bal = await getTokenBalance(chainId, plan.quoteToken);
    if (bal < need) {
      if (!p.autoSwapStable) {
        throw new Error(`Butuh ${fmt(need, plan.quoteDecimals)} ${plan.quoteSymbol}, saldo ${fmt(bal, plan.quoteDecimals)}`);
      }
      const { prepareStableDepositForMint } = await import('./swap.js');
      await prepareStableDepositForMint({
        chainId,
        stableToken: plan.quoteToken,
        sizeMode: 'fixed',
        balancePercent: 100,
        fixedAmountHuman: Number(fmt(need, plan.quoteDecimals)) * 1.01,
        autoSwap: true,
      });
    }
  }

  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1200);

  if (p.protocol === 'v4') {
    const { ensurePermit2Allowance, encodeMintUnlockDataMulti, computePoolId } = await import('./v4.js');
    const key = p.poolKey!;
    await ensurePermit2Allowance(chainId, p.memeToken, plan.memeAmount);
    if (!plan.quoteIsNative) await ensurePermit2Allowance(chainId, plan.quoteToken, need);
    // re-plan at the latest tick after the approval txs
    plan = await planDoubleSided(p);
    const qMax = quoteMax(plan.quoteAmount);
    const amount0Max = plan.memeIs0 ? plan.memeAmount : qMax;
    const amount1Max = plan.memeIs0 ? qMax : plan.memeAmount;
    const unlockData = encodeMintUnlockDataMulti({
      poolKey: key,
      legs: [{ tickLower: plan.tickLower, tickUpper: plan.tickUpper, liquidity: plan.liquidity, amount0Max, amount1Max }],
      recipient,
      useNative: plan.quoteIsNative,
    });
    const posm = CHAINS[chainId].v4PositionManager;
    const value = plan.quoteIsNative ? qMax : 0n;
    try {
      await client.simulateContract({
        address: posm,
        abi: v4PositionManagerAbi,
        functionName: 'modifyLiquidities',
        args: [unlockData, deadline],
        account: recipient,
        value,
      });
    } catch (e) {
      throw new Error(`Double side mint would revert: ${(e instanceof Error ? e.message : String(e)).slice(0, 240)}`);
    }
    const hash = await wallet.writeContract({
      address: posm,
      abi: v4PositionManagerAbi,
      functionName: 'modifyLiquidities',
      args: [unlockData, deadline],
      account: wallet.account!,
      chain: wallet.chain,
      value,
      gas: 1_200_000n,
    });
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`Double side mint reverted: ${hash}`);
    let tokenId = 0n;
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== posm.toLowerCase()) continue;
      try {
        const d = decodeEventLog({ abi: v4PositionManagerAbi, data: log.data, topics: log.topics });
        if (d.eventName === 'Transfer') {
          const a = d.args as { to: Address; tokenId: bigint };
          if (a.to?.toLowerCase() === recipient.toLowerCase()) tokenId = a.tokenId;
        }
      } catch {
        /* other event */
      }
    }
    if (tokenId === 0n) throw new Error(`Minted but NFT id not found in tx ${hash}`);
    const poolId = computePoolId(key);
    return { ...plan, hash, txLink: txUrl(chainId, hash), tokenId, poolAddress: poolId, poolId, dex: 'uniswap' };
  }

  // ── v3 ──
  const dex = p.dex ?? 'uniswap';
  const { npm } = resolveV3Contracts(chainId, dex);
  const { ensureAllowance } = await import('./mint.js');
  await ensureAllowance(chainId, p.memeToken, npm, plan.memeAmount);
  await ensureAllowance(chainId, plan.quoteToken, npm, need);
  plan = await planDoubleSided(p);
  const qMax = quoteMax(plan.quoteAmount);
  const args = {
    token0: plan.token0,
    token1: plan.token1,
    fee: plan.fee,
    tickLower: plan.tickLower,
    tickUpper: plan.tickUpper,
    amount0Desired: plan.memeIs0 ? plan.memeAmount : qMax,
    amount1Desired: plan.memeIs0 ? qMax : plan.memeAmount,
    amount0Min: 0n,
    amount1Min: 0n,
    recipient,
    deadline,
  } as const;
  try {
    await client.simulateContract({ address: npm, abi: npmAbi, functionName: 'mint', args: [args], account: recipient });
  } catch (e) {
    throw new Error(`Double side mint would revert: ${(e instanceof Error ? e.message : String(e)).slice(0, 240)}`);
  }
  const hash = await wallet.writeContract({
    address: npm,
    abi: npmAbi,
    functionName: 'mint',
    args: [args],
    account: wallet.account!,
    chain: wallet.chain,
    gas: 900_000n,
  });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`Double side mint reverted: ${hash}`);
  let tokenId = 0n;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== npm.toLowerCase()) continue;
    try {
      const d = decodeEventLog({ abi: npmAbi, data: log.data, topics: log.topics });
      if (d.eventName === 'IncreaseLiquidity') {
        const a = d.args as { tokenId: bigint; amount0: bigint; amount1: bigint };
        tokenId = a.tokenId;
        plan = {
          ...plan,
          memeAmount: plan.memeIs0 ? a.amount0 : a.amount1,
          quoteAmount: plan.memeIs0 ? a.amount1 : a.amount0,
        };
      }
    } catch {
      /* other event */
    }
  }
  if (tokenId === 0n) throw new Error(`Minted but NFT id not found in tx ${hash}`);
  return { ...plan, hash, txLink: txUrl(chainId, hash), tokenId, poolAddress: p.poolAddress, dex };
}

function fmt(raw: bigint, decimals: number): string {
  const s = (Number(raw) / 10 ** decimals).toPrecision(8);
  return String(Number(s));
}
