import { test } from "node:test";
import assert from "node:assert/strict";
import { planProFlip, removableSlots, floorTo, takenFeeX } from "../engine/dlmmPro.js";

const slot = (index, lower, upper, unlocked = 100n, locked = 0n) => ({ index, lower, upper, unlocked, locked });

test("floorTo rounds down for negative ticks", () => {
  assert.equal(floorTo(-18973, 4), -18976);
  assert.equal(floorTo(25, 16), 16);
});

test("token flip: slot above price taken whole, straddling slot cut at the active column", () => {
  // spacing 10, price tick 155 → active column [150,160)
  const slots = [slot(0, 100, 200), slot(1, 170, 260), slot(2, 0, 120)];
  const p = planProFlip(slots, 155, 10, "token");
  assert.deepEqual(p.take.map((s) => s.index), [0, 1]);
  assert.deepEqual(p.keep, [{ lower: 100, upper: 160, liquidity: 100n }]);
  assert.deepEqual(p.target, [160, 260]);
  assert.deepEqual(p.active, [150, 160]);
});

test("sol flip mirrors below price", () => {
  const slots = [slot(0, 100, 200), slot(1, 0, 90), slot(2, 300, 400)];
  const p = planProFlip(slots, 155, 10, "sol");
  assert.deepEqual(p.take.map((s) => s.index), [0, 1]);
  assert.deepEqual(p.keep, [{ lower: 150, upper: 200, liquidity: 100n }]);
  assert.deepEqual(p.target, [0, 150]);
});

test("slot only covering the active column is skipped (like the active bin)", () => {
  const p = planProFlip([slot(0, 150, 160)], 155, 10, "token");
  assert.equal(p.take.length, 0);
  assert.equal(p.target, null);
});

test("locked or empty slots never move", () => {
  const p = planProFlip([slot(0, 200, 300, 100n, 5n), slot(1, 200, 300, 0n)], 155, 10, "token");
  assert.equal(p.take.length, 0);
});

test("identical cut parts merge into one kept slot", () => {
  const p = planProFlip([slot(0, 100, 200, 40n), slot(1, 100, 300, 60n)], 155, 10, "token");
  assert.deepEqual(p.keep, [{ lower: 100, upper: 160, liquidity: 100n }]);
  assert.deepEqual(p.target, [160, 300]);
});

test("removable slots: emptied + old empty ones, keep at least one slot", () => {
  const slots = [slot(0, 0, 10), slot(1, 10, 20, 0n), slot(2, 20, 30)];
  assert.deepEqual(removableSlots([slots[0]], 3, slots), [0, 1]);
  assert.deepEqual(removableSlots(slots, 3, slots), [0, 1]);
});

test("Pro token flip carries the token fees its withdraw claims (only the taken slots)", () => {
  const slots = [
    { index: 0, feeX: { toString: () => "11863207477" }, feeY: 1n },
    { index: 1, feeX: 500n, feeY: 0n },
    { index: 2, feeX: 900n, feeY: 0n }, // not taken: stays in the position
  ];
  assert.equal(takenFeeX(slots, [0, 1]), 11863207977n);
  assert.equal(takenFeeX(slots, []), 0n);
  assert.equal(takenFeeX(undefined, [0]), 0n);
});

test("reposition ranges keep the width and sit next to the price on the right side", async () => {
  const { repositionSide, proRepositionTicks } = await import("../engine/dlmmPro.js");
  const { classicRepositionBins } = await import("../engine/dlmm.js");
  assert.equal(repositionSide({ active: 10, lower: 0, upper: 9 }), "y");
  assert.equal(repositionSide({ active: -1, lower: 0, upper: 9 }), "x");
  assert.equal(repositionSide({ active: 5, lower: 0, upper: 9 }), null);
  // Pro, spacing 256, price tick -51000 (column -200): 8 columns
  assert.deepEqual(proRepositionTicks({ cur: -51000, spacing: 256, columns: 8, side: "y" }), { lower: -53248, upper: -51200, columns: 8 });
  assert.deepEqual(proRepositionTicks({ cur: -51000, spacing: 256, columns: 8, side: "x" }), { lower: -50944, upper: -48896, columns: 8 });
  // Classic: 30 bins, active 100
  assert.deepEqual(classicRepositionBins({ active: 100, bins: 30, side: "y" }), { min: 71, max: 100 });
  assert.deepEqual(classicRepositionBins({ active: 100, bins: 30, side: "x" }), { min: 101, max: 130 });
});

test("Pro deploy rebuilds on a preflight 'Blockhash not found' (nothing was sent)", async () => {
  const { retryOnPriceMove, isStaleBlockhash } = await import("../engine/dlmmPro.js");
  assert.ok(isStaleBlockhash(new Error("Simulation failed. \nMessage: Transaction simulation failed: Blockhash not found.")));
  assert.ok(!isStaleBlockhash(new Error("block height exceeded")), "expiry after send is not retried");
  let n = 0;
  const out = await retryOnPriceMove(async () => { if (++n === 1) throw new Error("Simulation failed. Message: Transaction simulation failed: Blockhash not found."); return "ok"; }, { delayMs: 1 });
  assert.equal(out, "ok");
  assert.equal(n, 2);
});

test("Pro deposit API: a hanging request does not hold the Positions screen once cached", async () => {
  const { proDeposits } = await import("../engine/dlmmPro.js");
  const W = "Wslow", P = "Pslow";
  const first = await proDeposits(W, P, { fetcher: async () => ({ pos1: { d: 1 } }), fastMs: 20 });
  assert.deepEqual(first, { pos1: { d: 1 } });
  let release;
  const hang = () => new Promise((r) => { release = () => r({ pos1: { d: 2 } }); });
  const t = Date.now();
  const second = await proDeposits(W, P, { fetcher: hang, fastMs: 20 });
  assert.ok(Date.now() - t < 500, "answered from cache instead of waiting for the API");
  assert.deepEqual(second, { pos1: { d: 1 } });
  release();
  await new Promise((r) => setTimeout(r, 5));
  const third = await proDeposits(W, P, { fetcher: async () => { throw new Error("down"); }, fastMs: 20 });
  assert.deepEqual(third, { pos1: { d: 2 } }, "slow answer refreshed the cache; API down falls back to it");
});

test("Pro token flip re-adds every withdrawn token, not the pre-flip estimate (real 6YyT8 leftover)", async () => {
  const { reAddAmount } = await import("../engine/dlmmPro.js");
  // Tx 3pEGmETM: withdraw put 634859181999 token in the wallet, the kept part took 17445803124,
  // the estimate said 528201545479, so 89211833396 (14%) stayed behind.
  const real = { side: "token", gotX: 634859181999n, gotY: 0n, keepX: 17445803124n, keepY: 0n, planAmount: 528201545479n, ySol: true, lamports: 10_000_000_000n };
  const amount = reAddAmount(real);
  assert.equal(amount, 617413378875n);
  assert.equal(real.gotX - real.keepX - amount, 0n, "nothing left in the wallet");
  // SOL side still capped by the estimate and by free lamports.
  assert.equal(reAddAmount({ side: "sol", gotX: 0n, gotY: 5_000_000_000n, keepX: 0n, keepY: 0n, planAmount: 4_000_000_000n, ySol: true, lamports: 20_000_000_000n }), 4_000_000_000n);
});
