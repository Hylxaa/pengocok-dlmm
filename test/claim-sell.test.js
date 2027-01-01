import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
process.env.STORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "claimsell-"));
const { claimedDelta } = await import("../bot/positions.js");

test("claim & sell only sells what the claim added", () => {
  assert.equal(claimedDelta(1000n, 1250n), 250n); // old 1000 stays in wallet
  assert.equal(claimedDelta(0n, 500n), 500n);
  assert.equal(claimedDelta(1000n, 1000n), 0n);   // fee was 0 / only SOL
  assert.equal(claimedDelta(1000n, 900n), 0n);    // balance dropped meanwhile: never sell
});

test("only Jupiter balance-lag errors are retried", async () => {
  const { isStaleBalanceError } = await import("../engine/wallet.js");
  assert.equal(isStaleBalanceError("Insufficient funds"), true);
  assert.equal(isStaleBalanceError("insufficient balance"), true);
  assert.equal(isStaleBalanceError("Could not find any route"), false);
  assert.equal(isStaleBalanceError(undefined), false);
});

test("exit & sell only sells what the exit added, never old wallet balance", async () => {
  const { sellExited } = await import("../bot/positions.js");
  const p = { pair: "GOAT-SOL" };
  const swaps = [];
  const swap = async (o) => { swaps.push(o.amount_raw); return { success: true, tx: "SIG" }; };
  // 100 already in the wallet, exit adds 25 -> sell 25, not 125
  let out = await sellExited(p, "MINT", 100n, { readRaw: async () => 125n, swap, delayMs: 1 });
  assert.deepEqual(swaps, ["25"]);
  assert.match(out.lines[0], /GOAT → SOL/);
  assert.equal(out.tx, "SIG");
  // pre-exit balance unreadable -> nothing is sold
  swaps.length = 0;
  out = await sellExited(p, "MINT", null, { readRaw: async () => 999n, swap, delayMs: 1 });
  assert.deepEqual(swaps, []);
  assert.match(out.lines[0], /gak dijual/);
  // exit added nothing (RPC never shows a rise) -> no swap
  out = await sellExited(p, "MINT", 100n, { readRaw: async () => 100n, swap, delayMs: 1 });
  assert.deepEqual(swaps, []);
  assert.match(out.lines[0], /Tidak ada token/);
  // RPC lags one read, then shows the exit tokens
  let n = 0;
  await sellExited(p, "MINT", 100n, { readRaw: async () => (n++ === 0 ? 100n : 140n), swap, delayMs: 1 });
  assert.deepEqual(swaps, ["40"]);
});
