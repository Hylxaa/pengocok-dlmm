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
