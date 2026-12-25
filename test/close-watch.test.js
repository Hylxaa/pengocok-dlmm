import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.STORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "closewatch-"));
const { runCloseWatch, forgetWatched, closedText, diffWatch } = await import("../bot/close-watch.js");

const pos = (position, pair = "JELLYT-SOL") => ({ position, pool: "Pool1", pair, kind: "dlmm" });

let walletSeq = 0;
function harness() {
  const W = `Wallet${++walletSeq}`; // own wallet per test: no shared watch state
  const sent = [];
  let current = [];
  let partial = false;
  const onChain = new Set();
  const run = () => runCloseWatch({
    notify: async (t) => { sent.push(t); },
    wallets: () => [W],
    scan: async () => ({ positions: current, partial }),
    accountExists: async (p) => onChain.has(p),
  });
  return {
    sent, onChain, run,
    set: (list) => { current = list; for (const p of list) onChain.add(p.position); },
    setPartial: (v) => { partial = v; },
  };
}

test("message matches the requested text", () => {
  assert.equal(closedText("JELLYT-SOL"), "📕 JELLYT-SOL tidak lagi on-chain.\nDitutup di luar bot - dihapus dari daftar pantau.");
});

test("first scan only seeds, never notifies", () => {
  const { next, candidates } = diffWatch({ Old: { pair: "A-SOL", missing: 5 } }, [pos("P1")], false);
  assert.deepEqual(candidates, []);
  assert.ok(next.P1);
  assert.equal(next.Old, undefined);
});

test("closed outside the bot: one notice after two missing scans + account gone", async () => {
  const h = harness();
  h.set([pos("PA1")]);
  await h.run();              // seed
  h.set([]);
  h.onChain.delete("PA1");    // closed on Meteora web
  await h.run();              // missing once → no notice yet
  assert.equal(h.sent.length, 0);
  await h.run();              // missing twice + gone on-chain → notice
  assert.deepEqual(h.sent, [closedText("JELLYT-SOL")]);
  await h.run();              // never repeats
  assert.equal(h.sent.length, 1);
});

test("RPC partial scan never produces a notice", async () => {
  const h = harness();
  h.set([pos("PB1", "OOPS-SOL")]);
  await h.run();
  h.set([]);
  h.onChain.delete("PB1");
  h.setPartial(true);
  for (let i = 0; i < 4; i++) await h.run();
  assert.equal(h.sent.length, 0);
});

test("position missing from scan but still on-chain is not reported", async () => {
  const h = harness();
  h.set([pos("PC1", "MOVED-SOL")]);
  await h.run();
  h.set([]);                  // still exists on-chain (e.g. moved / scan glitch)
  await h.run();
  await h.run();
  assert.equal(h.sent.length, 0);
});

test("position closed through the bot is not reported", async () => {
  const h = harness();
  h.set([pos("PD1", "BOT-SOL")]);
  await h.run();
  forgetWatched("PD1");
  h.set([]);
  h.onChain.delete("PD1");
  await h.run();
  await h.run();
  assert.equal(h.sent.length, 0);
});
