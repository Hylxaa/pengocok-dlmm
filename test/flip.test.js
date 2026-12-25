import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.STORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "dlmm-flip-"));
const auto = await import("../auto-flip.js");
const { selectFlipBins } = await import("../engine/dlmm.js");
const menu = await import("../bot/flip-menu.js");

const A = "AbXUsns6ktWpZmJs9DHRddPUjTN7L7VqHVsWhqAdtiLB";

test("token trigger: flips only after moving down past last flip bin by binMove", () => {
  const f = (activeBin, anchor = -500) => auto.shouldFlip({ side: "token", activeBin, anchor, binMove: 10 });
  assert.equal(f(-509), false);
  assert.equal(f(-510), true);
  assert.equal(f(-480), false, "price up: never flips");
  assert.equal(f(-505), false, "up then back down, not past anchor-10: no flip");
  assert.equal(f(-520, -510), true, "next flip 10 bins past the new anchor");
  assert.equal(f(-515, -510), false);
});

test("SOL trigger mirrors token: flips only after moving up past anchor by binMove", () => {
  const f = (activeBin, anchor = -500) => auto.shouldFlip({ side: "sol", activeBin, anchor, binMove: 10 });
  assert.equal(f(-491), false);
  assert.equal(f(-490), true);
  assert.equal(f(-530), false, "price down: SOL side never flips");
});

test("bin selection: token-only above active, SOL-only below, skips mixed and active bin", () => {
  const bins = [
    { binId: -12, positionXAmount: "0", positionYAmount: "500" },
    { binId: -11, positionXAmount: "0", positionYAmount: "400" },
    { binId: -10, positionXAmount: "7", positionYAmount: "9" },   // active
    { binId: -9, positionXAmount: "3", positionYAmount: "2" },    // mixed
    { binId: -8, positionXAmount: "100", positionYAmount: "0" },
    { binId: -7, positionXAmount: "200", positionYAmount: "0" },
    { binId: -6, positionXAmount: "0", positionYAmount: "0" },    // empty
  ];
  assert.deepEqual(selectFlipBins(bins, -10, "token"), { binIds: [-8, -7], amountRaw: 300n });
  assert.deepEqual(selectFlipBins(bins, -10, "sol"), { binIds: [-12, -11], amountRaw: 900n });
});

test("More, strategy and confirm screens match the reference", () => {
  const m = menu.moreView(A);
  assert.ok(m.text.startsWith("<b>More</b>\nWithdraw &amp; Add processes only bins for the selected asset."));
  assert.deepEqual(m.rows.map((r) => r.map((b) => b.text)), [
    ["Withdraw & Add 100% (Token)"], ["Withdraw & Add 100% (SOL)"], ["Auto Withdraw & Add"], ["Back"],
  ]);
  const s = menu.strategyView("token", A);
  assert.equal(s.text, "<b>Withdraw &amp; Add (TOKEN)</b> · choose a strategy");
  assert.deepEqual(s.rows.map((r) => r.map((b) => b.text)), [["Spot", "Curve", "Bid-Ask"], ["Back"]]);
  const plan = { side: "token", lower: -470, upper: -401, activeBin: -394, price: "0.000019832557844345004", binIds: [-393] };
  const c = menu.confirmView(plan, "bid_ask", A, new Date("2026-12-24T18:17:31Z"));
  assert.deepEqual(c.text.split("\n"), [
    "<b>Withdraw &amp; Add · token-only 100%</b>",
    "Strategy: Bid-Ask",
    "Unchanged range: [-470 … -401]",
    "Bin aktif: -394",
    "Pool price: 0.000019832557844345004",
    "Bin SOL/campuran dilewati. Assets are not sold. The position is not closed.",
    "🕒 <i>diperbarui 01:17:31 WIB</i>",
  ]);
  assert.deepEqual(c.rows.map((r) => r.map((b) => b.text)), [["Confirm"], ["Refresh price", "Cancel"]]);
  const none = menu.confirmView({ ...plan, binIds: [] }, "bid_ask", A);
  assert.ok(!none.rows.flat().some((b) => b.text === "Confirm"), "no Confirm when nothing to flip");
  for (const v of [m, s, c]) for (const b of v.rows.flat()) assert.ok(Buffer.byteLength(b.callback_data) <= 64, b.callback_data);
});

test("Auto screen matches the reference and fits callback limits", () => {
  const v = menu.autoView(A);
  assert.deepEqual(v.text.split("\n"), [
    "<b>Auto Withdraw &amp; Add</b>", "━━━━━━━━━━━━━━━━━━━━", "", "Status · Off", "",
    "Choose the asset, strategy and bin movement for this position.",
  ]);
  assert.deepEqual(v.rows.map((r) => r.map((b) => b.text)), [
    ["✓ Token", "SOL", "Both"], ["Spot", "Curve", "✓ Bid-Ask"], ["Bin movement · 10"], ["Enable"], ["‹ Back to More"],
  ]);
  for (const b of v.rows.flat()) assert.ok(Buffer.byteLength(b.callback_data) <= 64, b.callback_data);
});

test("auto runner: flips once past the anchor, moves the anchor, never re-flips on the way back", async () => {
  const wallet = "W1";
  auto.setAutoCfg(A, { enabled: true, asset: "token", strategy: "bid_ask", binMove: 10, anchors: { token: -500 }, wallet, pool: "P", name: "INSTAR-SOL" });
  const calls = [];
  const notes = [];
  let bin = -505;
  const deps = {
    notify: async (t) => notes.push(t),
    keypairFor: (w) => (w === wallet ? { publicKey: "k" } : null),
    activeBinOf: async () => ({ binId: bin }),
    flip: async (a) => { calls.push({ ...a, bin }); return { success: true, activeBin: bin, range: [bin + 1, bin + 20], remove_txs: ["r"], add_txs: ["a"], plan: { binIds: [1] } }; },
  };
  await menu.runAutoFlips(deps);
  assert.equal(calls.length, 0, "-505 is not past -510");
  bin = -510;
  await menu.runAutoFlips(deps);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].side, "token");
  assert.equal(calls[0].strategy, "bid_ask");
  assert.equal(auto.getAutoCfg(A).anchors.token, -510, "anchor moved to the flip bin");
  assert.ok(notes[0].includes("Auto Withdraw &amp; Add"));
  for (const b of [-495, -470, -500, -519]) { bin = b; await menu.runAutoFlips(deps); }
  assert.equal(calls.length, 1, "up, then back down above -520: no flip");
  bin = -520;
  await menu.runAutoFlips(deps);
  assert.equal(calls.length, 2);
});

test("auto runner: half-done flip disables auto; closed position removes config", async () => {
  auto.setAutoCfg(A, { enabled: true, anchors: { token: -500 }, wallet: "W1", pool: "P", name: "X" });
  const notes = [];
  const base = { notify: async (t) => notes.push(t), keypairFor: () => ({}), activeBinOf: async () => ({ binId: -520 }) };
  await menu.runAutoFlips({ ...base, flip: async () => ({ success: false, partial: true, error: "boom", remove_txs: ["r"], add_txs: [] }) });
  assert.equal(auto.getAutoCfg(A).enabled, false);
  assert.ok(notes.at(-1).includes("dimatikan"));
  auto.setAutoCfg(A, { enabled: true, anchors: { token: -500 } });
  await menu.runAutoFlips({ ...base, flip: async () => ({ success: false, position_missing: true, error: "gone" }) });
  assert.deepEqual(auto.listEnabled(), []);
});

test("auto runner: wallet removed from the bot means no action", async () => {
  auto.setAutoCfg(A, { enabled: true, anchors: { token: -500 }, wallet: "gone", pool: "P", name: "X" });
  let called = false;
  await menu.runAutoFlips({ notify: async () => {}, keypairFor: () => null, activeBinOf: async () => ({ binId: -600 }), flip: async () => { called = true; return {}; } });
  assert.equal(called, false);
});

test("Pro flip menus offer Wave, classic DLMM does not", () => {
  assert.deepEqual(menu.strategyView("sol", A, "pro").rows[0].map((b) => b.text), ["Spot", "Curve", "Bid-Ask", "Wave"]);
  assert.deepEqual(menu.strategyView("sol", A, "dlmm").rows[0].map((b) => b.text), ["Spot", "Curve", "Bid-Ask"]);
  const pro = menu.autoView(A, { asset: "token", strategy: "wave", binMove: 10, enabled: false }, "pro");
  assert.deepEqual(pro.rows[1].map((b) => b.text), ["Spot", "Curve", "Bid-Ask", "✓ Wave"]);
  for (const b of pro.rows.flat()) assert.ok(Buffer.byteLength(b.callback_data) <= 64, b.callback_data);
});
