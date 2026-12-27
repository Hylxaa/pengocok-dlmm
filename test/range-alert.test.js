import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.STORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "dlmm-range-"));
const store = await import("../store.js");
const { checkOutOfRange } = await import("../bot/range-alert.js");

const base = { pool: "P", pool_name: "GOAT-SOL", kind: "dlmm", min_bin: -544, max_bin: -456 };

test("a closed position stops alerting and is dropped after two empty reads", async () => {
  store.addPosition({ ...base, position: "CLOSED1", alerted: true });
  const notes = [];
  const deps = { accountExists: async () => false, activeOf: async () => ({ binId: -459 }), notify: async (t) => notes.push(t) };
  await checkOutOfRange(deps);
  assert.deepEqual(notes, [], "no 'Kembali in-range' for a position that is gone");
  assert.equal(store.loadPositions().length, 1, "one empty read (lagging RPC) keeps it");
  await checkOutOfRange(deps);
  assert.deepEqual(notes, []);
  assert.equal(store.loadPositions().length, 0, "second empty read drops it");
});

test("a live position still gets out / back in range notices once each", async () => {
  store.addPosition({ ...base, position: "LIVE1", alerted: false });
  const notes = [];
  let bin = -440;
  const deps = { accountExists: async () => true, activeOf: async () => ({ binId: bin }), notify: async (t) => notes.push(t) };
  await checkOutOfRange(deps);
  await checkOutOfRange(deps);
  bin = -459;
  await checkOutOfRange(deps);
  await checkOutOfRange(deps);
  assert.deepEqual(notes, ["🔴 OUT OF RANGE: GOAT-SOL", "🟢 Kembali in-range: GOAT-SOL"]);
  store.removePosition("LIVE1");
});
