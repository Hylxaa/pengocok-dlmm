// Builds the DLMM-style PnL card for a tracked EVM position (single or a ladder's rungs).
// Every number comes from the bot's own ledger PnL plus on-chain ticks; the chart is real
// pool candles with the real tick range drawn on it.
import { getTokenMeta } from '../chain/tokens.js';
import { orientedPriceAtTick, resolvePriceOrientation } from '../chain/prices.js';
import type { SupportedChainId } from '../config.js';
import type { TrackedPosition } from '../db/index.js';
import type { PositionPnl } from '../pnl/compute.js';
import {
  durationText,
  fetchEvmCandles,
  priceAt,
  renderEvmPnlCard,
  wibStamp,
  type Candle,
} from '../pnl/dlmmCard.js';

export async function buildEvmPnlCard(params: {
  chainId: SupportedChainId;
  rows: TrackedPosition[];
  pnl: PositionPnl;
  exit: boolean;
  exitLabel?: string;
  /** live pool tick when the position is still open */
  currentTick?: number | null;
  /** private card: money hidden, only the percentage */
  private?: boolean;
}): Promise<Buffer> {
  const { chainId, rows, pnl, exit } = params;
  const head = rows[0]!;
  const [m0, m1] = await Promise.all([
    getTokenMeta(chainId, head.token0 as `0x${string}`),
    getTokenMeta(chainId, head.token1 as `0x${string}`),
  ]);
  const orientation = resolvePriceOrientation({ symbol0: m0.symbol, symbol1: m1.symbol });
  const baseAddr = orientation.baseSymbol === m0.symbol ? head.token0 : head.token1;
  const at = (tick: number) =>
    orientedPriceAtTick({
      chainId,
      token0: head.token0,
      token1: head.token1,
      decimals0: m0.decimals,
      decimals1: m1.decimals,
      symbol0: m0.symbol,
      symbol1: m1.symbol,
      tick,
      orientation,
    }).value;

  const lowers = rows.map((r) => r.tickLower).filter((t): t is number => t != null);
  const uppers = rows.map((r) => r.tickUpper).filter((t): t is number => t != null);
  let rangeLow: number | null = null;
  let rangeHigh: number | null = null;
  if (lowers.length && uppers.length) {
    const a = at(Math.min(...lowers));
    const b = at(Math.max(...uppers));
    rangeLow = Math.min(a, b);
    rangeHigh = Math.max(a, b);
  }

  const openedMs = Math.min(...rows.map((r) => r.openedAt));
  const closedMs = exit ? Math.max(...rows.map((r) => r.closedAt ?? Date.now())) : Date.now();
  const fromSec = Math.floor(openedMs / 1000);
  const toSec = Math.floor(closedMs / 1000);

  let candles: Candle[] = [];
  if (head.poolAddress) {
    try {
      candles = await fetchEvmCandles(chainId, head.poolAddress, baseAddr, fromSec, toSec);
    } catch (e) {
      console.warn('[card] candles', e instanceof Error ? e.message : String(e));
    }
  }
  const livePx = params.currentTick != null ? at(params.currentTick) : null;
  const exitPrice = livePx ?? (candles.length ? priceAt(candles, toSec) : null);
  const inRange =
    exitPrice != null && rangeLow != null && rangeHigh != null
      ? exitPrice >= rangeLow && exitPrice <= rangeHigh
      : null;

  const ladder = rows.length > 1;
  return renderEvmPnlCard({
    pair: `${orientation.baseSymbol}/${orientation.quoteSymbol}`,
    subtitle: `${head.protocol.toUpperCase()} · ${chainName(chainId)}`,
    kindLabel: head.protocol === 'v4' ? 'V4' : head.dex === 'pancakeswap' ? 'PCS V3' : 'V3',
    chain: chainName(chainId),
    quoteSymbol: orientation.quoteSymbol,
    pnlUsd: pnl.pnlUsd,
    pnlPct: pnl.pnlPct,
    depositUsd: pnl.depositsUsd > 0 ? pnl.depositsUsd : null,
    exitValueUsd: exit ? pnl.withdrawalsUsd : pnl.currentValueUsd,
    feesUsd: pnl.feesClaimedUsd + pnl.unclaimedFeesUsd,
    durationText: durationText(openedMs, closedMs),
    strategy: ladder ? `Bid-Ask ${rows.length}` : 'Spot',
    binsLabel: 'FEE TIER',
    bins: `${Number((head.fee / 10000).toFixed(2))}%`,
    exitLabel: params.exitLabel ?? (exit ? 'MANUAL EXIT' : 'OPEN'),
    candles,
    entryTime: fromSec,
    entryPrice: candles.length ? priceAt(candles, fromSec) : null,
    exitTime: candles.length ? toSec : null,
    exitPrice,
    inRange,
    rangeLow,
    rangeHigh,
    closedAt: wibStamp(closedMs),
    private: params.private === true,
  });
}

function chainName(id: number): string {
  return id === 8453 ? 'BASE' : id === 56 ? 'BSC' : id === 4663 ? 'ROBINHOOD' : id === 1 ? 'ETHEREUM' : String(id);
}
