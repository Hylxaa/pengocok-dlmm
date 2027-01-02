// Create-v4 planner (read-only): what the 🆕 Create v4 pool panel shows before anything is
// sent. Pool key, first price, range ticks for the chosen side, deposit amounts, mcap and the
// wallet check. The same ticks / amounts rules are used by the create handler, so the preview
// and the mint agree.
import type { Address, Hex } from 'viem';
import { CHAINS, type SupportedChainId } from '../config.js';
import { stateViewAbi } from './abis.js';
import { getPublicClient } from './clients.js';
import { getTokenBalance, getTokenMeta, getTokenTotalSupply, humanToRaw, parsePercentOfBalance } from './tokens.js';
import { getWrappableNative, isWrappedNative } from './wrap.js';
import { computeSingleSidedRange } from './ticks.js';
import { doubleSidedTicks } from './doubleSided.js';
import { askUpsideToWidthPercent } from './flip.js';
import { buildCreateV4PoolKey, computePoolId, marketQuotePerMeme, type V4PoolKey } from './v4.js';
import { getTokenPriceUsd } from '../price/dexscreener.js';
import {
  defaultInitPct,
  doubleQuoteNeedRaw,
  quotePerMemeAtTick,
  tickForQuotePerMeme,
  type CreateSide,
} from '../bot/createPool.js';

const ZERO = '0x0000000000000000000000000000000000000000';

export type CreateV4Input = {
  chainId: SupportedChainId;
  memeToken: Address;
  quoteToken: Address;
  fee: number;
  tickSpacing: number;
  side: CreateSide;
  /** range preset: -X% (quote), +X% (token), ±X% (double); 100 = to the end / full range */
  rangePick: number;
  /** custom first price (quote per 1 token); default = market with the side's offset */
  initPrice?: number;
  sizeMode: 'fixed' | 'percent';
  fixedAmountHuman: number;
  balancePercent: number;
};

export type CreateV4Plan = {
  poolKey: V4PoolKey;
  poolId: Hex;
  /** pool with this key is already live: it mints at the live price, init price is ignored */
  exists: boolean;
  memeIs0: boolean;
  memeSym: string;
  quoteSym: string;
  memeDecimals: number;
  quoteDecimals: number;
  quoteIsNative: boolean;
  market: number | null;
  initPrice: number | null;
  initTick: number | null;
  /** single-sided width sent to the mint (0-100, 100 = Max / ∞) */
  widthPercent: number;
  tickLower: number | null;
  tickUpper: number | null;
  lowPrice: number | null;
  highPrice: number | null;
  mcap: { market: number | null; init: number | null; lo: number | null; hi: number | null };
  /** what goes in: quote (quote side), token (token side), token + quote (double) */
  memeRaw: bigint;
  quoteRaw: bigint;
  memeBal: bigint;
  quoteAvail: bigint;
  quoteUsd: number;
  memeUsdAtInit: number;
  /** why it cannot be created right now (null = ready) */
  blocker: string | null;
  /** quote short but a stable that auto-swap can fill */
  shortQuote: boolean;
};

const LN_TICK = Math.log(1.0001);

export function singleWidthFor(side: CreateSide, pick: number): number {
  if (pick >= 100) return 100;
  return side === 'token' ? Math.round(askUpsideToWidthPercent(pick) * 10) / 10 : pick;
}

/** Quote the wallet can put in: native pools count native (after gas) + wrapped. */
export async function availableQuoteFor(chainId: SupportedChainId, quote: Address): Promise<bigint> {
  const wrapped = CHAINS[chainId].wrapped;
  if (quote.toLowerCase() === ZERO) {
    const [nat, w] = await Promise.all([getWrappableNative(chainId), getTokenBalance(chainId, wrapped)]);
    return nat + w;
  }
  const bal = await getTokenBalance(chainId, quote);
  return isWrappedNative(chainId, quote) ? bal + (await getWrappableNative(chainId)) : bal;
}

export async function planCreateV4(p: CreateV4Input): Promise<CreateV4Plan> {
  const poolKey = buildCreateV4PoolKey(p.chainId, p.memeToken, p.quoteToken, p.fee, p.tickSpacing);
  const poolId = computePoolId(poolKey);
  const memeIs0 = poolKey.currency0.toLowerCase() === p.memeToken.toLowerCase();
  const quoteIsNative = p.quoteToken.toLowerCase() === ZERO;
  const [memeMeta, quoteMeta] = await Promise.all([getTokenMeta(p.chainId, p.memeToken), getTokenMeta(p.chainId, p.quoteToken)]);
  const dM = memeMeta.decimals;
  const dQ = quoteMeta.decimals;

  const client = getPublicClient(p.chainId);
  const [slot, market, supplyRaw, quoteUsdRaw, memeBal, quoteAvail] = await Promise.all([
    client
      .readContract({ address: CHAINS[p.chainId].v4StateView, abi: stateViewAbi, functionName: 'getSlot0', args: [poolId] })
      .then((r) => r as readonly [bigint, number, number, number])
      .catch(() => null),
    marketQuotePerMeme(p.chainId, p.memeToken, p.quoteToken).catch(() => null),
    getTokenTotalSupply(p.chainId, p.memeToken).catch(() => 0n),
    getTokenPriceUsd(p.chainId, p.quoteToken).catch(() => null),
    getTokenBalance(p.chainId, p.memeToken).catch(() => 0n),
    availableQuoteFor(p.chainId, p.quoteToken).catch(() => 0n),
  ]);
  const exists = !!slot && slot[0] > 0n;
  const quoteUsd = quoteUsdRaw != null && quoteUsdRaw > 0 ? quoteUsdRaw : 0;
  const supply = Number(supplyRaw) / 10 ** dM;
  const mcapAt = (price: number | null) => (price && quoteUsd > 0 && supply > 0 ? price * quoteUsd * supply : null);

  let initTick: number | null = null;
  let initPrice: number | null = null;
  if (exists) {
    initTick = Number(slot![1]);
    initPrice = quotePerMemeAtTick(initTick, memeIs0, dM, dQ);
  } else {
    initPrice = p.initPrice ?? (market ? market * (1 + defaultInitPct(p.side) / 100) : null);
    if (initPrice) initTick = tickForQuotePerMeme(initPrice, memeIs0, dM, dQ);
  }

  const widthPercent = singleWidthFor(p.side, p.rangePick);
  let tickLower: number | null = null;
  let tickUpper: number | null = null;
  let blocker: string | null = null;
  if (initTick != null) {
    try {
      const r =
        p.side === 'double'
          ? doubleSidedTicks(initTick, poolKey.tickSpacing, p.rangePick, memeIs0)
          : computeSingleSidedRange({
              currentTick: initTick,
              tickSpacing: poolKey.tickSpacing,
              widthPercent,
              // quote side deposits the quote, token side the token
              depositIsToken0: p.side === 'quote' ? !memeIs0 : memeIs0,
            });
      tickLower = r.tickLower;
      tickUpper = r.tickUpper;
    } catch (e) {
      blocker = e instanceof Error ? e.message : String(e);
    }
  } else {
    blocker = `No market price for ${memeMeta.symbol} · set ✏️ Init price`;
  }
  const pa = tickLower != null ? quotePerMemeAtTick(tickLower, memeIs0, dM, dQ) : null;
  const pb = tickUpper != null ? quotePerMemeAtTick(tickUpper, memeIs0, dM, dQ) : null;
  const lowPrice = pa != null && pb != null ? Math.min(pa, pb) : null;
  const highPrice = pa != null && pb != null ? Math.max(pa, pb) : null;

  // amounts
  let memeRaw = 0n;
  let quoteRaw = 0n;
  let shortQuote = false;
  const stableQuote = [CHAINS[p.chainId].usdg, CHAINS[p.chainId].usdt, CHAINS[p.chainId].usdc].some(
    (x) => !!x && x.toLowerCase() === p.quoteToken.toLowerCase(),
  );
  if (p.side === 'quote') {
    quoteRaw = p.sizeMode === 'fixed' ? humanToRaw(p.fixedAmountHuman, dQ) : parsePercentOfBalance(quoteAvail, p.balancePercent);
    if (quoteRaw > quoteAvail) {
      if (stableQuote) shortQuote = true;
      else blocker ??= `Need ${fmt(quoteRaw, dQ)} ${quoteMeta.symbol} · wallet ${fmt(quoteAvail, dQ)}`;
    }
  } else {
    memeRaw = p.sizeMode === 'fixed' ? humanToRaw(p.fixedAmountHuman, dM) : parsePercentOfBalance(memeBal, p.balancePercent);
    if (memeBal <= 0n) blocker ??= `Wallet holds no ${memeMeta.symbol}`;
    else if (memeRaw > memeBal) blocker ??= `Need ${fmt(memeRaw, dM)} ${memeMeta.symbol} · wallet ${fmt(memeBal, dM)}`;
    if (p.side === 'double' && initTick != null && tickLower != null && tickUpper != null) {
      const need = doubleQuoteNeedRaw(Number(memeRaw), initTick, tickLower, tickUpper, memeIs0);
      quoteRaw = BigInt(Math.ceil(need * 1.005));
      if (quoteRaw > quoteAvail) {
        if (stableQuote) shortQuote = true;
        else blocker ??= `Need ${fmt(quoteRaw, dQ)} ${quoteMeta.symbol} · wallet ${fmt(quoteAvail, dQ)}`;
      }
    }
  }
  if ((p.side === 'quote' ? quoteRaw : memeRaw) <= 0n) blocker ??= 'Amount is 0';

  return {
    poolKey,
    poolId,
    exists,
    memeIs0,
    memeSym: memeMeta.symbol,
    quoteSym: quoteMeta.symbol,
    memeDecimals: dM,
    quoteDecimals: dQ,
    quoteIsNative,
    market,
    initPrice,
    initTick,
    widthPercent,
    tickLower,
    tickUpper,
    lowPrice,
    highPrice,
    mcap: { market: mcapAt(market), init: mcapAt(initPrice), lo: mcapAt(lowPrice), hi: mcapAt(highPrice) },
    memeRaw,
    quoteRaw,
    memeBal,
    quoteAvail,
    quoteUsd,
    memeUsdAtInit: initPrice && quoteUsd > 0 ? initPrice * quoteUsd : 0,
    blocker,
    shortQuote,
  };
}

export function fmt(raw: bigint, decimals: number): string {
  const v = Number(raw) / 10 ** decimals;
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(2)}K`;
  return String(Number(v.toPrecision(6)));
}

void LN_TICK;
