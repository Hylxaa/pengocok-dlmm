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
