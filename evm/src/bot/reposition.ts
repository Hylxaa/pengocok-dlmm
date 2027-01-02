// ♻️ Reposition engine (EVM): close the out-of-range position (ladder = every rung), then open a
// new one next to the current price with what came out. Booking mirrors a normal close + deploy.
import type { Address } from 'viem';
import { CHAINS, type DexId, type SupportedChainId } from '../config.js';
import {
  getLadderIdFor,
  getTrackedPosition,
  listLadderPositions,
  markClosed,
  recordLedger,
  recordOpenPosition,
  setPositionLabel,
} from '../db/index.js';
import { listPositionsFast, type OnChainPosition } from '../chain/positions.js';
import { closeLadder, closePosition, type CloseResult } from '../chain/close.js';
import { mintSingleSided } from '../chain/mint.js';
import { getEffectiveDepositBalance, getNativeBalance } from '../chain/wrap.js';
import { getTokenBalance, getTokenMeta, humanToFloat } from '../chain/tokens.js';
import { getTokenPriceUsd } from '../price/dexscreener.js';
import { repoSide, spanTicks, widthPercentForSpan, type RepoChoice, type RepoSide } from './repositionPlan.js';
import { orientedPriceAtTick, resolvePriceOrientation } from '../chain/prices.js';
import type { RungView } from './ladderView.js';

/** Deposit-side amount the position holds now (principal) and its unclaimed fee, raw. */
export function heldAmounts(t: RepoTarget, side: RepoSide): { principal: bigint; fee: bigint } {
  let principal = 0n;
  let fee = 0n;
  for (const m of t.members) {
    principal += side.held === 'token0' ? m.amount0 : m.amount1;
    fee += side.held === 'token0' ? m.tokensOwed0 : m.tokensOwed1;
  }
  return { principal, fee };
}

const fmtAmt = (raw: bigint, decimals: number) => {
  const v = humanToFloat(raw, decimals);
  return v >= 1000 ? v.toFixed(2) : v >= 1 ? String(Number(v.toFixed(6))) : String(Number(v.toPrecision(6)));
};

const ZERO = '0x0000000000000000000000000000000000000000';

export type RepoTarget = {
  chainId: SupportedChainId;
  protocol: 'v3' | 'v4';
  dex: DexId;
  tokenId: string;
  ladderId: string | null;
  rungIds: string[];
  members: OnChainPosition[];
  name: string;
  tag: string;
};

/** Live state of the position (every open rung of its ladder). */
export async function loadRepoTarget(
  chainId: SupportedChainId,
  tokenId: bigint,
  protocol: 'v3' | 'v4',
  dex: DexId,
): Promise<RepoTarget | null> {
  const id = tokenId.toString();
  const ladderId = getLadderIdFor(chainId, id);
  const rungs = ladderId ? listLadderPositions(chainId, ladderId, 'open') : [];
  const rungIds = rungs.length ? rungs.map((r) => r.tokenId) : [id];
  const want = new Set(rungIds);
  const open = await listPositionsFast(chainId);
  const members = open.filter((p) => want.has(p.tokenId.toString()) && (p.protocol ?? 'v3') === protocol);
  if (!members.length) return null;
  const tracked = getTrackedPosition(id, chainId);
  const m = members[0]!;
  const core = new Set(['WETH', 'WBNB', 'USDC', 'USDG', 'USDT', 'ETH', 'BNB']);
  const pair = !core.has(m.symbol0.toUpperCase()) ? m.symbol0 : !core.has(m.symbol1.toUpperCase()) ? m.symbol1 : `${m.symbol0}/${m.symbol1}`;
  return {
    chainId,
    protocol,
    dex,
    tokenId: id,
    ladderId: rungIds.length > 1 ? ladderId : null,
    rungIds,
    members,
    name: tracked?.label ?? pair,
    tag: rungIds.length > 1 ? `🪜×${rungIds.length}` : `#${id}`,
  };
}

export type RepoOutcome =
  | {
      ok: true;
      side: RepoSide;
      tag: string;
      exitTx: string | null;
      deployTx: string;
      received: string;
      feeKept: string | null;
      modal: string;
      rungs: RungView[];
    }
  | { ok: false; halfDone: boolean; error: string; exitTx?: string | null };

const isNativeish = (chainId: SupportedChainId, a: string) =>
  a.toLowerCase() === ZERO || a.toLowerCase() === CHAINS[chainId].wrapped.toLowerCase();

export async function executeReposition(t: RepoTarget, choice: RepoChoice): Promise<RepoOutcome> {
  const { chainId, protocol, dex } = t;
  const side = repoSide(t.members);
  if (!side) return { ok: false, halfDone: false, error: 'Masih in range, belum perlu reposition.' };
  const head = t.members[0]!;
  const held = side.address as Address;
  const wrapped = CHAINS[chainId].wrapped as Address;
  const native = isNativeish(chainId, held);

  // Wallet before the exit: the new position gets exactly what THIS exit returned.
  const before = native
    ? { nat: await getNativeBalance(chainId), tok: await getTokenBalance(chainId, wrapped) }
    : { nat: 0n, tok: await getTokenBalance(chainId, held) };

  let closed: CloseResult[];
  try {
    if (t.ladderId && t.rungIds.length > 1) {
      const res = await closeLadder(
        chainId,
        t.ladderId,
        t.rungIds.map((id) => ({ tokenId: BigInt(id), protocol, dex })),
      );
      if (!res.closed.length) throw new Error(res.failed.map((f) => `#${f.tokenId} ${f.error}`).join('; ') || 'close failed');
      closed = res.closed;
    } else {
      closed = [await closePosition(chainId, BigInt(t.tokenId), protocol, dex)];
    }
  } catch (e) {
    return { ok: false, halfDone: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 300) };
  }

  for (const c of closed) {
    recordLedger({ chainId, tokenId: c.tokenId.toString(), kind: 'withdrawal', usd: c.withdrawalUsd - c.feesPortionUsd, amountHuman: c.amount0Human + c.amount1Human, txHash: c.hash, protocol, dex });
    if (c.feesPortionUsd > 0) recordLedger({ chainId, tokenId: c.tokenId.toString(), kind: 'fee_claim', usd: c.feesPortionUsd, txHash: c.hash, protocol, dex });
    markClosed(chainId, c.tokenId.toString(), protocol, dex);
  }
  const exitTx = closed.at(-1)?.txLink ?? null;

  try {
    const after = native
      ? { nat: await getNativeBalance(chainId), tok: await getTokenBalance(chainId, wrapped) }
      : { nat: 0n, tok: await getTokenBalance(chainId, held) };
    const d = (a: bigint, b: bigint) => (a > b ? a - b : 0n);
    const recovered = d(after.tok, before.tok) + d(after.nat, before.nat);
    if (recovered <= 0n) throw new Error(`gak ada ${side.symbol} yang masuk wallet dari exit`);

    // Fee stays in the wallet, the principal goes into the new position (friend-bot rule).
    const feeRaw = heldAmounts(t, side).fee;
    const principal = recovered > feeRaw ? recovered - feeRaw : recovered;
    let amount = (principal * BigInt(Math.round(Math.min(100, Math.max(1, choice.pct))))) / 100n;
    const eff = await getEffectiveDepositBalance(chainId, native ? wrapped : held);
    if (amount > eff.effective) amount = eff.effective; // gas spent on the exit comes out of native
    if (amount <= 0n) throw new Error(`saldo ${side.symbol} kosong setelah gas`);

    const widthPercent = choice.width === 'same' ? widthPercentForSpan(spanTicks(t.members)) : choice.width;
    const strategy = protocol === 'v4' ? choice.strategy : 'spot';
    const mintDex: DexId = protocol === 'v4' ? 'uniswap' : dex;
    // v4 takes the exact raw amount. The v3 path ignores depositAmountRaw and would spend the
    // whole wallet balance, so it gets the same amount as a fixed size (a hair under, never over).
    const depMeta = await getTokenMeta(chainId, native ? wrapped : held);
    const v3Fixed = Math.floor(humanToFloat(amount, depMeta.decimals) * 0.9999 * 1e9) / 1e9;
    if (protocol === 'v3' && !(v3Fixed > 0)) throw new Error(`amount ${side.symbol} terlalu kecil`);
    const mint = await mintSingleSided({
      chainId,
      poolAddress: String(head.poolAddress ?? head.poolId ?? ''),
      depositToken: held,
      balancePercent: 100,
      sizeMode: protocol === 'v4' ? 'percent' : 'fixed',
      fixedAmountHuman: protocol === 'v4' ? 0 : v3Fixed,
      depositAmountRaw: protocol === 'v4' ? amount : undefined,
      widthPercent,
      strategy,
      rungs: strategy === 'bidask' ? choice.rungs : undefined,
      protocol,
      dex: mintDex,
      poolKey: head.poolKey,
      poolId: head.poolId,
    });

    // Book the new position exactly like a normal deploy.
    const meta = await getTokenMeta(chainId, native ? wrapped : held);
    const human = humanToFloat(mint.depositAmount, meta.decimals);
    const usd = ((await getTokenPriceUsd(chainId, held)) ?? 0) * human;
    const legs = mint.legs?.length
      ? mint.legs
      : [{ tokenId: mint.tokenId, tickLower: mint.tickLower, tickUpper: mint.tickUpper, amount: mint.depositAmount }];
    const ladderId = legs.length > 1 ? `ld_${mint.hash.slice(2, 14)}` : undefined;
    const proto = mint.protocol ?? protocol;
    for (const [i, leg] of legs.entries()) {
      recordOpenPosition({
        chainId, tokenId: leg.tokenId.toString(), poolAddress: String(mint.poolAddress), token0: mint.token0, token1: mint.token1,
        fee: mint.fee, tickLower: leg.tickLower, tickUpper: leg.tickUpper, protocol: proto, dex: mint.dex ?? mintDex,
        ladderId, rungIndex: ladderId ? i : undefined,
      });
      const legHuman = humanToFloat(leg.amount, meta.decimals);
      recordLedger({
        chainId, tokenId: leg.tokenId.toString(), kind: 'deposit', tokenAddress: held, amountRaw: leg.amount.toString(),
        amountHuman: legHuman, usd: human > 0 ? (usd * legHuman) / human : 0, txHash: mint.hash, protocol: proto, dex: mint.dex ?? mintDex,
      });
      setPositionLabel(chainId, leg.tokenId.toString(), t.name, proto, mint.dex ?? mintDex);
    }
    const orientation = resolvePriceOrientation({ symbol0: head.symbol0, symbol1: head.symbol1 });
    const px = (tick: number) => orientedPriceAtTick({ ...head, tick, orientation }).value;
    const cur = px(mint.currentTick);
    const dist = (tick: number) => (cur > 0 ? Math.abs(1 - px(tick) / cur) * 100 : 0);
    const rungs: RungView[] = legs
      .map((l) => ({
        nearPct: Math.min(dist(l.tickLower), dist(l.tickUpper)),
        farPct: Math.max(dist(l.tickLower), dist(l.tickUpper)),
        usd: human > 0 ? (usd * humanToFloat(l.amount, meta.decimals)) / human : 0,
        state: 'waiting' as const,
        tokenId: l.tokenId.toString(),
        amountText: `${fmtAmt(l.amount, meta.decimals)} ${side.symbol}`,
      }))
      .sort((a, b) => a.nearPct - b.nearPct);
    return {
      ok: true,
      side,
      tag: legs.length > 1 ? `🪜×${legs.length} #${legs[0]!.tokenId}` : `#${mint.tokenId}`,
      exitTx,
      deployTx: mint.txLink,
      received: `${fmtAmt(recovered, meta.decimals)} ${side.symbol}`,
      feeKept: feeRaw > 0n && recovered > feeRaw ? `${fmtAmt(feeRaw, meta.decimals)} ${side.symbol}` : null,
      modal: `${fmtAmt(mint.depositAmount, meta.decimals)} ${side.symbol} ($${usd.toFixed(2)})`,
      rungs,
    };
  } catch (e) {
    return { ok: false, halfDone: true, error: (e instanceof Error ? e.message : String(e)).slice(0, 300), exitTx };
  }
}
