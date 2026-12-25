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
