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

test("Pro shape: far side heavier = bid ask, near heavier = curve, flat = spot", () => {
  const mk = (f) => Array.from({ length: 9 }, (_, i) => ({ lower: -100 - (i + 1) * 10, upper: -100 - i * 10, liquidity: String(f(i)) }));
  assert.equal(strategyFromShape(mk((i) => 100 * (i + 1)), -100), "bid_ask");
  assert.equal(strategyFromShape(mk((i) => 100 * (9 - i)), -100), "curve");
  assert.equal(strategyFromShape(mk(() => 500), -100), "spot");
  assert.equal(strategyFromShape([], 0), null);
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
