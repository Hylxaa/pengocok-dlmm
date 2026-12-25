import test from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";

const { waitForOwner } = await import("../engine/dlmm.js");
const LB = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
const SYS = new PublicKey("11111111111111111111111111111111");

test("waitForOwner waits until a just-created position is visible", async () => {
  const seq = [null, { owner: SYS }, { owner: LB }];
  let i = 0;
  const conn = { getAccountInfo: async () => seq[Math.min(i++, seq.length - 1)] };
  assert.equal(await waitForOwner(conn, LB, LB, { delayMs: 1, timeoutMs: 1000 }), true);
  assert.equal(i, 3);
  assert.equal(await waitForOwner({ getAccountInfo: async () => null }, LB, LB, { delayMs: 1, timeoutMs: 20 }), false);
});

test("add tx is retried only on 'account not visible yet' errors", async () => {
  const { sendRetryVisible } = await import("../engine/dlmm.js");
  const stale = Object.assign(new Error("Simulation failed. custom program error: 0xbbf"), { logs: ["AccountOwnedByWrongProgram"] });
  let n = 0;
  const flaky = async () => { if (++n < 3) throw stale; return "SIG"; };
  assert.equal(await sendRetryVisible({}, {}, [], { delayMs: 1, send: flaky }), "SIG");
  assert.equal(n, 3);
  let m = 0;
  const broke = async () => { m++; throw new Error("insufficient funds"); };
  await assert.rejects(sendRetryVisible({}, {}, [], { delayMs: 1, send: broke }), /insufficient/);
  assert.equal(m, 1, "other errors are not retried");
});

test("add tx carries the create slot as minContextSlot; lagging node (-32016) is retried", async () => {
  const { sendRetryVisible, isNotVisibleYet } = await import("../engine/dlmm.js");
  assert.equal(isNotVisibleYet(new Error("failed to send transaction: Minimum context slot has not been reached")), true);
  const seen = [];
  let n = 0;
  const send = async (_c, _t, _s, opts) => { seen.push(opts); if (++n < 2) throw new Error("Minimum context slot has not been reached"); return "SIG"; };
  assert.equal(await sendRetryVisible({}, {}, [], { delayMs: 1, minContextSlot: 123, send }), "SIG");
  assert.deepEqual(seen.map((o) => o.minContextSlot), [123, 123]);
});
