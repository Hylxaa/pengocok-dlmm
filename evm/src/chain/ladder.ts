import { assertOutOfRange, computeSingleSidedRange } from './ticks.js';

/** Liquidity shape for a mint. 'spot' = one uniform position (Uniswap's only native shape);
 *  'bidask' = stacked positions weighted toward the far edge, mirroring Meteora DLMM. */
export type LiquidityStrategy = 'spot' | 'bidask';

/** Default rung count. The user picks 3 / 5 / 7 / 10 (LADDER_CHOICES). */
export const LADDER_RUNGS = 5;
export const LADDER_CHOICES = [3, 5, 7, 10] as const;

export function parseLadderRungs(v: unknown, fallback = LADDER_RUNGS): number {
  const n = Number(v);
  return (LADDER_CHOICES as readonly number[]).includes(n) ? n : fallback;
}

/** Kept for callers that still import it; the ladder now ramps deposit 1:2:..:N. */
export const LADDER_TILT = 8;

const HALF_LN_TICK = 0.5 * Math.log(1.0001);

export type LadderRung = {
  /** 0 = rung touching market, N-1 = rung at the far edge (the floor) */
  index: number;
  tickLower: number;
  tickUpper: number;
  /** deposit-token amount for this rung */
  amount: bigint;
  /** price ratio vs spot at this rung's near edge (1.0 = at spot) */
  nearRatio: number;
  /** price ratio vs spot at this rung's far edge */
  farRatio: number;
};

/**
 * Bid-ask ladder: N single-sided positions side by side (no overlap). The range is cut into
 * N bands of equal width in tick space (each band drops the price by the same ratio), and
 * the deposit is split 1 : 2 : … : N, so the band furthest from market holds the most.
 * Example 3 rungs, 50% range, 200 USDC: 0–20.6% 33.33 · 20.6–37% 66.67 · 37–50% 100.
 */
export function computeLadder(params: {
  currentTick: number;
  tickSpacing: number;
  widthPercent: number;
  /** true if depositing token0 */
  depositIsToken0: boolean;
  depositAmount: bigint;
  /** % of price for near-edge buffer (default 0 = tightest legal gap) */
  edgeBufferPercent?: number;
  /** rung count (3 / 5 / 7 / 10); default LADDER_RUNGS */
  rungs?: number;
}): LadderRung[] {
  const {
    currentTick,
    tickSpacing,
    widthPercent,
    depositIsToken0,
    depositAmount,
    edgeBufferPercent = 0,
    rungs = LADDER_RUNGS,
  } = params;

  if (depositAmount <= 0n) throw new Error('depositAmount must be positive');
  if (rungs < 1) throw new Error('rungs must be >= 1');

  const span = computeSingleSidedRange({
    currentTick,
    tickSpacing,
    widthPercent,
    depositIsToken0,
    edgeBufferPercent,
  });
  const below = span.side === 'below';
  const nearTick = below ? span.tickUpper : span.tickLower;
  const farTick = below ? span.tickLower : span.tickUpper;
  const spanSteps = Math.abs(farTick - nearTick) / tickSpacing;

  if (spanSteps < rungs) {
    // Not enough tick spacings to cut into N bands: one Spot position.
    return [{
      index: 0,
      tickLower: span.tickLower,
      tickUpper: span.tickUpper,
      amount: depositAmount,
      nearRatio: 1,
      farRatio: ratioAt(farTick, nearTick, below),
    }];
  }

  const dir = below ? -1 : 1;
  const steps: number[] = [];
  for (let k = 0; k <= rungs; k += 1) {
    const raw = Math.round((k * spanSteps) / rungs);
    steps.push(k === 0 ? 0 : Math.max(raw, steps[k - 1] + 1));
  }
  steps[rungs] = spanSteps;
  const boundaries = steps.map((st) => nearTick + dir * st * tickSpacing);

  // Weights 1..N; rounding remainder goes to the far rung so the sum is exact.
  const total = BigInt((rungs * (rungs + 1)) / 2);
  const amounts = Array.from({ length: rungs }, (_, i) => (depositAmount * BigInt(i + 1)) / total);
  amounts[rungs - 1] += depositAmount - amounts.reduce((x, y) => x + y, 0n);

  const out: LadderRung[] = [];
  for (let i = 0; i < rungs; i += 1) {
    const near = boundaries[i];
    const far = boundaries[i + 1];
    const tickLower = below ? far : near;
    const tickUpper = below ? near : far;
    assertOutOfRange({ currentTick, tickLower, tickUpper, depositIsToken0 });
    out.push({
      index: i,
      tickLower,
      tickUpper,
      amount: amounts[i],
      nearRatio: ratioAt(near, nearTick, below),
      farRatio: ratioAt(far, nearTick, below),
    });
  }
  return out;
}

/**
 * Price ratio vs the near edge, in deposit-buying-power terms: 1.0 at spot falling toward
 * (1 − widthPercent/100) at the floor, for either side of the market.
 */
function ratioAt(tick: number, nearTick: number, below: boolean): number {
  return Math.exp((below ? 1 : -1) * 2 * HALF_LN_TICK * (tick - nearTick));
}
