import { test } from "node:test";
import assert from "node:assert/strict";
import { strategyFromType, strategyFromIx, strategyFromShape } from "../engine/strategy.js";

test("maps on-chain strategy type names", () => {
  assert.equal(strategyFromType("BidAskImBalanced"), "bid_ask");
  assert.equal(strategyFromType("SpotOneSide"), "spot");
  assert.equal(strategyFromType("CurveBalanced"), "curve");
  assert.equal(strategyFromType("Weird"), null);
});

test("reads strategy from add_liquidity_by_strategy2 (real JELLYT deposit shape)", () => {
  const ix = { name: "add_liquidity_by_strategy2", data: { liquidity_parameter: { strategy_parameters: { strategy_type: { BidAskImBalanced: {} } } } } };
  assert.equal(strategyFromIx(ix), "bid_ask");
  assert.equal(strategyFromIx({ name: "initialize_position", data: {} }), null);
});

test("Pro shape: side-by-side ranges, deeper far = Wave/Bid-Ask, deeper near = curve, flat = spot", () => {
  // Side-by-side ranges with different liquidity are not a web Bid-Ask stack (equal layers), so
  // growing depth with unequal weights reads as Wave.
  const mk = (f) => Array.from({ length: 9 }, (_, i) => ({ lower: -100 - (i + 1) * 10, upper: -100 - i * 10, liquidity: String(f(i)) }));
  assert.equal(strategyFromShape(mk((i) => 100 * (i + 1)), -100), "wave");
  assert.equal(strategyFromShape(mk((i) => 100 * (9 - i)), -100), "curve");
  assert.equal(strategyFromShape(mk(() => 500), -100), "spot");
  assert.equal(strategyFromShape([], 0), null);
  assert.equal(strategyFromShape([{ lower: -200, upper: -100, liquidity: "5" }], -50), "spot", "one range = Spot");
});

test("Meteora web opens with rebalance_liquidity: slopes decide the strategy (real 84nB2b8x opening)", async () => {
  const { strategyFromRebalanceAdd, strategyFromOpening } = await import("../engine/strategy.js");
  const BN = (await import("bn.js")).default;
  // Decoded from tx 398MF85X / 3XqrNJNR (web Bid-Ask, 9.1 SOL, bins -623..-530): y0 = delta_y > 0, flag 0.
  const webBidAsk = { x0: new BN(0), y0: new BN(2038407), delta_x: new BN(0), delta_y: new BN(2038407), bit_flag: 0 };
  assert.equal(strategyFromRebalanceAdd(webBidAsk), "bid_ask");
  assert.equal(strategyFromRebalanceAdd({ ...webBidAsk, delta_y: new BN(0) }), "spot");
  assert.equal(strategyFromRebalanceAdd({ ...webBidAsk, bit_flag: 8 }), "curve", "mask 8 = negative delta_y");
  assert.equal(strategyFromRebalanceAdd({ x0: new BN(0), y0: new BN(0), delta_x: new BN(0), delta_y: new BN(0), bit_flag: 0 }), "none", "layout-only add");
  const rb = (adds) => ({ name: "rebalance_liquidity", data: { params: { adds } } });
  assert.equal(strategyFromOpening([rb([webBidAsk]), rb([webBidAsk])]), "bid_ask");
  assert.equal(strategyFromOpening([rb([webBidAsk]), rb([{ ...webBidAsk, delta_y: new BN(0) }])]), null, "conflicting legs = unknown, not a guess");
});

test("Pro shape from stacked web layers (real RUSHPAD GnuSfrhB = web Bid-Ask, 8 equal ranges)", async () => {
  const { meteoraProLayers } = await import("../engine/dlmmPro.js");
  const L = 0x12805e3762;
  // Decoded open_position + add_liquidity of tx YFxPiRNe: shared bottom -68352, equal liquidity.
  const real = [-56064, -57600, -59136, -60672, -62208, -63744, -65280, -66816].map((u) => ({ lower: -68352, upper: u, liquidity: String(L) }));
  assert.equal(strategyFromShape(real, -54500), "bid_ask", "price above the range (SOL side)");
  const sqrtAt = (t) => 1.0001 ** (t / 2);
  const shape = (strategy, cur, lower, upper, side) => {
    const pool = { tickCurrentId: cur, tickSpacing: 256, sqrtPrice: sqrtAt(cur) };
    return meteoraProLayers({ strategy, pool, lower, upper, sqrtAt, side }).map((r) => ({ lower: r.tickLowerId, upper: r.tickUpperId, liquidity: String(1000 * (r.weight || 1)) }));
  };
  for (const [cur, lower, upper, side, label] of [[-51100, -62208, -51200, "y", "SOL below price"], [-62400, -62208, -51200, "x", "token above price"]]) {
    for (const st of ["spot", "curve", "bid_ask", "wave"]) {
      assert.equal(strategyFromShape(shape(st, cur, lower, upper, side), cur), st, `${st} ${label}`);
    }
  }
});
