import test from "node:test";
import assert from "node:assert/strict";
import { shortAddr, fmtNum, fmtUsd, solscanTx, strategyLabel } from "../bot/format.js";

test("shortAddr", () => {
  assert.equal(shortAddr("So11111111111111111111111111111111111111112"), "So11..1112");
});
test("fmtNum trims", () => {
  assert.equal(fmtNum(1.5), "1.5");
  assert.equal(fmtNum(0.123456, 4), "0.1235");
});
test("fmtUsd", () => {
  assert.equal(fmtUsd(1234.5), "$1,234.50");
  assert.equal(fmtUsd(-3.2), "-$3.20");
});
test("solscanTx", () => {
  assert.equal(solscanTx("abc"), "https://solscan.io/tx/abc");
});
test("strategyLabel", () => {
  assert.equal(strategyLabel("spot"), "Spot");
  assert.equal(strategyLabel("bid_ask"), "Bid-Ask");
  assert.equal(strategyLabel("curve"), "Curve");
});

test("txLine: tx links are short labels, not full Solscan URLs", async () => {
  const { txLine, txLink } = await import("../bot/format.js");
  assert.equal(txLink("SIG1"), '<a href="https://solscan.io/tx/SIG1">tx</a>');
  assert.equal(txLine(["SIG1"]), 'Tx: <a href="https://solscan.io/tx/SIG1">tx</a>');
  // an action split into several txs still shows ONE link: the last tx (it finished the action)
  assert.equal(txLine(["A", "B", "C"]), 'Tx: <a href="https://solscan.io/tx/C">tx</a>');
  assert.equal(txLine([]), null);
  assert.equal(txLine(undefined), null);
  assert.equal(txLine([null, "X"]), 'Tx: <a href="https://solscan.io/tx/X">tx</a>');
});
