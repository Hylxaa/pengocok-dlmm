import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Address } from 'viem';

// Isolate the local JSON "DB" + wallet store from the real data/ dir before any module
// that reads config.* is imported — config resolution is lazy but resolves the whole
// AppConfig object (including wallet) on first property access, and that must never touch
// a real wallet file or the production ledger. No RPC/network calls happen in this file:
// every deposit recorded below omits tokenAddress/amountHuman, so the PnL repricer never
// looks up a live price.
const tmpRoot = path.join(os.tmpdir(), `unicrit-bidask-test-${process.pid}-${Date.now()}`);
process.env.DB_PATH = path.join(tmpRoot, 'bot.json');
process.env.WALLETS_PATH = path.join(tmpRoot, 'wallets.json');
process.env.TELEGRAM_BOT_TOKEN ??= 'test-token';
process.env.TELEGRAM_USER_IDS ??= '1';
process.env.PRIVATE_KEY ??= `0x${'11'.repeat(32)}`;

const { computeLadder, LADDER_RUNGS } = await import('../src/chain/ladder.js');
const {
  askUpsideToWidthPercent,
  deriveAskRange,
  resolveAskRange,
  ladderAvgPriceUsd,
} = await import('../src/chain/flip.js');
const { canBatchCloseLadder } = await import('../src/chain/close.js');
const { recordLedger } = await import('../src/db/index.js');
const { computeLadderPnl, computePositionPnl } = await import('../src/pnl/compute.js');
type LadderFill = Awaited<ReturnType<typeof import('../src/chain/flip.js').computeLadderFill>>;

// ── ask mirror ───────────────────────────────────────────────────────────────

describe('resolveAskRange (ask mirror)', () => {
  it("spans the bid's full range when the bid is fully filled to its floor", () => {
    // askIsToken0=true → the ask sells upward, into higher ticks.
    const bidRungs = [
      { tickLower: -100_000, tickUpper: -50_000 },
      { tickLower: -100_000, tickUpper: -60_000 },
    ];
    const plan = resolveAskRange({
      mode: 'mirror',
      askWidthPercent: 100,
      currentTick: -100_000, // price traded all the way down to the bid's floor
      bidRungs,
      askIsToken0: true,
    });
    assert.equal(plan.mode, 'mirror');
    assert.equal(plan.fellBackToFixed, false);
    assert.equal(plan.anchorTick, -100_000); // anchored at the bid's floor
    assert.equal(plan.anchoredBelowSpot, false); // spot == floor here, nothing extra to anchor
  });

  it('anchors at spot — not the floor — on a half-filled flip, spanning only the retrace left', () => {
    const bidRungs = [{ tickLower: -100_000, tickUpper: -50_000 }];
    const halfFilledSpot = -70_000; // strictly between the floor and the bid's top
    const plan = resolveAskRange({
      mode: 'mirror',
      askWidthPercent: 100,
      currentTick: halfFilledSpot,
      bidRungs,
      askIsToken0: true,
    });
    assert.equal(plan.anchorTick, halfFilledSpot);
    assert.equal(plan.anchoredBelowSpot, false);
    assert.ok(plan.ceilingRatio > 1); // there is a real retrace above spot to sell into
  });

  it("falls back to the fixed width once price is at or above the bid's top", () => {
    const bidRungs = [{ tickLower: -100_000, tickUpper: -50_000 }];
    const plan = resolveAskRange({
      mode: 'mirror',
      askWidthPercent: 30,
      currentTick: -40_000, // above the bid's top — no retrace left to mirror
      bidRungs,
      askIsToken0: true,
    });
    assert.equal(plan.fellBackToFixed, true);
    assert.equal(plan.mode, 'fixed');
    assert.equal(plan.widthPercent, askUpsideToWidthPercent(30));
  });

  it('deriveAskRange returns null when the bid has no usable tick bounds', () => {
    assert.equal(
      deriveAskRange({
        currentTick: 0,
        bidRungs: [{ tickLower: null, tickUpper: null }],
        askIsToken0: true,
      }),
      null,
    );
  });
});

describe('askUpsideToWidthPercent (ask ceiling math)', () => {
  it('converts a literal ask upside into the width computeSingleSidedRange expects', () => {
    assert.ok(Math.abs(askUpsideToWidthPercent(30) - 23.0769) < 0.001); // ceiling +30%
    assert.ok(Math.abs(askUpsideToWidthPercent(50) - 33.3333) < 0.001); // ceiling +50%
  });

  it('is a no-op for zero or negative upside', () => {
    assert.equal(askUpsideToWidthPercent(0), 0);
    assert.equal(askUpsideToWidthPercent(-10), -10);
  });
});

// ── Flip: bid entry and ask exit are mirror formulas, not the same one ───────

describe('ladderAvgPriceUsd (Flip)', () => {
  const baseFill: LadderFill = {
    quoteRemaining: 0n,
    baseAcquired: 0n,
    quoteToken: '0x0000000000000000000000000000000000000001' as Address,
    baseToken: '0x0000000000000000000000000000000000000002' as Address,
    quoteDecimals: 18,
    baseDecimals: 18,
    filled: 1,
    depositedRaw: 0n,
  };

  it('reports "avg entry" for a bid: quote spent per base bought', () => {
    const fill: LadderFill = {
      ...baseFill,
      depositedRaw: 1_000_000_000_000_000_000_000n, // 1000 quote deposited
      quoteRemaining: 0n, // fully spent
      baseAcquired: 500_000_000_000_000_000_000n, // 500 base bought
    };
    const r = ladderAvgPriceUsd({
      fill,
      side: 'bid',
      depositPriceUsd: 2, // quote = $2
      acquiredPriceUsd: 999, // must be ignored on the bid side
    });
    assert.equal(r?.label, 'avg entry');
    assert.ok(Math.abs((r?.usd ?? 0) - 4) < 1e-9); // 1000 quote * $2 / 500 base = $4/base
  });

  it('reports "avg exit" for an ask: quote received per base sold — the mirror formula', () => {
    const fill: LadderFill = {
      ...baseFill,
      depositedRaw: 500_000_000_000_000_000_000n, // 500 base deposited (an ask sells base)
      quoteRemaining: 0n, // fully sold
      baseAcquired: 1_000_000_000_000_000_000_000n, // 1000 quote received
    };
    const r = ladderAvgPriceUsd({
      fill,
      side: 'ask',
      depositPriceUsd: 999, // must be ignored on the ask side
      acquiredPriceUsd: 2, // quote received = $2 each
    });
    assert.equal(r?.label, 'avg exit');
    assert.ok(Math.abs((r?.usd ?? 0) - 4) < 1e-9); // same $4/base, opposite formula
  });

  it('returns null before anything has traded', () => {
    assert.equal(
      ladderAvgPriceUsd({ fill: baseFill, side: 'bid', depositPriceUsd: 1, acquiredPriceUsd: 1 }),
      null,
    );
  });
});

// ── ladder aggregate: rung shape ──────────────────────────────────────────────

describe('computeLadder (ladder aggregate shape)', () => {
  const base = {
    currentTick: 0,
    tickSpacing: 60,
    widthPercent: 30,
    depositIsToken0: false,
    depositAmount: 1_000_000_000n,
  };

  it('splits the full deposit across rungs with no leftover dust', () => {
    const rungs = computeLadder(base);
    assert.equal(
      rungs.reduce((a, r) => a + r.amount, 0n),
      base.depositAmount,
    );
  });

  it('rungs sit side by side: each starts where the previous one ended, no overlap', () => {
    const rungs = computeLadder(base);
    for (let i = 1; i < rungs.length; i++) {
      assert.equal(rungs[i]!.tickUpper, rungs[i - 1]!.tickLower);
    }
  });

  it('deposit ramps 1 : 2 : … : N toward the far edge', () => {
    for (const n of [3, 5, 7, 10]) {
      const rungs = computeLadder({ ...base, rungs: n, depositAmount: 200_000_000n });
      assert.equal(rungs.length, n);
      const total = BigInt((n * (n + 1)) / 2);
      for (let i = 0; i < n - 1; i++) assert.equal(rungs[i]!.amount, (200_000_000n * BigInt(i + 1)) / total);
      for (let i = 1; i < n; i++) assert.ok(rungs[i]!.amount > rungs[i - 1]!.amount);
      assert.equal(rungs.reduce((x, r) => x + r.amount, 0n), 200_000_000n);
    }
  });

  it('3 rungs over 50% match the example: 0–20.6% · 20.6–37% · 37–50%, 33/67/100', () => {
    const rungs = computeLadder({ currentTick: 0, tickSpacing: 1, widthPercent: 50, depositIsToken0: false, depositAmount: 200_000_000n, rungs: 3 });
    const pct = (t: number) => (1 - Math.pow(1.0001, t)) * 100;
    assert.ok(Math.abs(pct(rungs[0]!.tickLower) - 20.6) < 0.2);
    assert.ok(Math.abs(pct(rungs[1]!.tickLower) - 37.0) < 0.2);
    assert.ok(Math.abs(pct(rungs[2]!.tickLower) - 50.0) < 0.2);
    assert.deepEqual(rungs.map((r) => r.amount), [33_333_333n, 66_666_666n, 100_000_001n]);
  });

  it('degenerates to a single Spot position when the range is too narrow for LADDER_RUNGS', () => {
    const rungs = computeLadder({ ...base, widthPercent: 0.05, tickSpacing: 10_000 });
    assert.equal(rungs.length, 1);
    assert.equal(rungs[0]!.amount, base.depositAmount);
  });

  it('default rung count is 5', () => {
    assert.equal(LADDER_RUNGS, 5);
    assert.equal(computeLadder(base).length, 5);
  });
});

// ── ladder aggregate: PnL sums rungs, never averages per-rung percentages ────

describe('computeLadderPnl (ladder aggregate PnL)', () => {
  it('sums each rung\'s USD figures and recomputes pct from the summed deposits', async () => {
    const chainId = 56 as const;
    const ids = ['bidask9001', 'bidask9002', 'bidask9003'];
    const deposits = [100, 300, 600]; // USD — heavily skewed toward the last rung
    const lives = [
      { valueUsd: 90, unclaimedFeesUsd: 0 }, // -10 USD alone
      { valueUsd: 330, unclaimedFeesUsd: 0 }, // +30 USD alone
      { valueUsd: 660, unclaimedFeesUsd: 0 }, // +60 USD alone
    ];
    for (let i = 0; i < ids.length; i++) {
      recordLedger({
        chainId,
        tokenId: ids[i]!,
        kind: 'deposit',
        usd: deposits[i]!,
        protocol: 'v4',
        dex: 'uniswap',
      });
    }

    const perRung = await Promise.all(
      ids.map((id, i) =>
        computePositionPnl(chainId, id, { ...lives[i]!, protocol: 'v4', dex: 'uniswap' }),
      ),
    );
    // Per-rung pcts are -10%, +10%, +10% — a naive average would read ~+3.3%.
    const wrongAveragePct = perRung.reduce((a, p) => a + (p.pnlPct ?? 0), 0) / perRung.length;

    const ladderPnl = await computeLadderPnl(
      chainId,
      'ld_test_aggregate',
      ids,
      new Map(ids.map((id, i) => [id, lives[i]!])),
      null,
    );

    assert.equal(ladderPnl.depositsUsd, 1000); // 100 + 300 + 600
    assert.equal(ladderPnl.pnlUsd, 80); // -10 + 30 + 60
    assert.ok(Math.abs(ladderPnl.pnlPct! - 8) < 1e-9); // 80 / 1000 * 100, not an average
    assert.notEqual(Math.round(ladderPnl.pnlPct! * 100), Math.round(wrongAveragePct * 100));
  });
});

// ── one-tx close wiring ────────────────────────────────────────────────────────

describe('canBatchCloseLadder (one-tx close wiring)', () => {
  it('batches a multi-rung v4 ladder into one transaction', () => {
    const rungs = Array.from({ length: LADDER_RUNGS }, () => ({ protocol: 'v4' as const }));
    assert.equal(canBatchCloseLadder(rungs), true);
  });

  it('never batches a single rung — nothing to batch', () => {
    assert.equal(canBatchCloseLadder([{ protocol: 'v4' }]), false);
  });

  it('never batches when any rung is v3 — v3 has no batched exit path', () => {
    assert.equal(
      canBatchCloseLadder([{ protocol: 'v4' }, { protocol: 'v4' }, { protocol: 'v3' }]),
      false,
    );
  });

  it('never batches an empty rung list', () => {
    assert.equal(canBatchCloseLadder([]), false);
  });
});
