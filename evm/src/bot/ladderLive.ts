// Live rung rows from on-chain ladder members (detail screen).
import type { SupportedChainId } from '../config.js';
import type { OnChainPosition } from '../chain/positions.js';
import { getLedgerEntries } from '../db/index.js';
import { orientedPriceAtTick, resolvePriceOrientation } from '../chain/prices.js';
import { rungState, type RungView } from './ladderView.js';

function priceOf(m: OnChainPosition, tick: number): number {
  const orientation = resolvePriceOrientation({ symbol0: m.symbol0, symbol1: m.symbol1 });
  return orientedPriceAtTick({ ...m, tick, orientation }).value;
}

/**
 * One row per rung: % band from the current price, USD now and how far the market has bought
 * through it. Fill = 1 − (deposit token still in the rung ÷ what was deposited into it), the
 * same rule as computeLadderFill, per rung. Rung 1 = the one closest to the price.
 */
export function liveRungs(chainId: SupportedChainId, members: OnChainPosition[]): RungView[] {
  if (!members.length) return [];
  const head = members[0]!;
  const cur = priceOf(head, head.currentTick);
  const rows = members.map((m) => {
    const lo = priceOf(m, m.tickLower);
    const hi = priceOf(m, m.tickUpper);
    const dist = (x: number) => (cur > 0 ? Math.abs(1 - x / cur) * 100 : 0);
    const dNear = Math.min(dist(lo), dist(hi));
    const dFar = Math.max(dist(lo), dist(hi));
    const deps = getLedgerEntries(chainId, m.tokenId.toString(), 'deposit', m.protocol, m.dex ?? 'uniswap');
    const dep = deps.find((x) => x.tokenAddress)?.tokenAddress?.toLowerCase() ?? null;
    const deposited = deps.reduce((a, e) => a + (e.amountRaw ? BigInt(e.amountRaw) : 0n), 0n);
    const side0 = dep != null && dep === m.token0.toLowerCase();
    const side1 = dep != null && dep === m.token1.toLowerCase();
    const left = side0 ? m.amount0 : side1 ? m.amount1 : null;
    const share = left != null && deposited > 0n ? Math.min(1, Number(left) / Number(deposited)) : 1;
    return { m, dNear, dFar, state: rungState(share), usd: m.valueUsd };
  });
  rows.sort((x, y) => x.dNear - y.dNear);
  return rows.map((r) => ({ nearPct: r.dNear, farPct: r.dFar, usd: r.usd, state: r.state, tokenId: r.m.tokenId.toString() }));
}
