import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.STORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "dlmm-flip-"));
const auto = await import("../auto-flip.js");
const { selectFlipBins, flipAddRange } = await import("../engine/dlmm.js");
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

test("strategy and confirm screens match the reference; Back returns to the position", () => {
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
  const w = menu.withdrawAddView(A);
  assert.deepEqual(w.rows.map((r) => r.map((b) => b.text)), [
    ["Withdraw & Add 100% (Token)"], ["Withdraw & Add 100% (SOL)"], ["Auto Withdraw & Add"], ["‹ Back"],
  ]);
  assert.equal(w.rows[3][0].callback_data, `pos:v:${A}`, "menu Back = position detail");
  assert.equal(s.rows[1][0].callback_data, `flip:m:${A}`, "inner Back = Withdraw & Add menu");
  assert.equal(c.rows[1][1].callback_data, `flip:m:${A}`);
  for (const v of [s, c]) for (const b of v.rows.flat()) assert.ok(Buffer.byteLength(b.callback_data) <= 64, b.callback_data);
});

test("Auto screen matches the reference and fits callback limits", () => {
  const v = menu.autoView(A);
  assert.deepEqual(v.text.split("\n"), [
    "<b>Auto Withdraw &amp; Add</b>", "━━━━━━━━━━━━━━━━━━━━", "", "Status · Off", "",
    "Choose the asset, strategy and bin movement for this position.",
  ]);
  assert.deepEqual(v.rows.map((r) => r.map((b) => b.text)), [
    ["✓ Token", "SOL", "Both"], ["Spot", "Curve", "✓ Bid-Ask"], ["Bin movement · 10"], ["Enable"], ["‹ Back"],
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

test("Pro auto uses price % turned into the pool's own columns, not a bin count", () => {
  // GOAT-SOL Pro: tick spacing 256 = 2.59% per column. 10 "bins" there used to mean ~23%.
  assert.equal(auto.columnsForPct(10, 256, "token"), 4);
  assert.ok(Math.abs(auto.priceMovePct(-4, 256) + 9.73) < 0.1, "4 columns down ≈ -9.7%");
  assert.equal(auto.columnsForPct(10, 256, "sol"), 4);
  assert.equal(auto.columnsForPct(3, 256, "token"), 1, "never below one column");
  assert.equal(auto.columnsForPct(10, 10, "token"), 105, "fine-grained pool: many columns");
  assert.equal(auto.columnsForPct(0, 256, "token"), 0);
  assert.equal(auto.columnsForPct(10, 0, "token"), 0, "unknown spacing: no flip");
  assert.equal(auto.moveSteps({ kind: "dlmm", binMove: 10, movePct: 3 }, "token", 256), 10, "classic keeps bins");
  assert.equal(auto.moveSteps({ kind: "pro", binMove: 10, movePct: 10 }, "token", 256), 4);
});

test("auto runner on a Pro pool: flips after the % move, measured in that pool's columns", async () => {
  auto.setAutoCfg(A, { enabled: true, kind: "pro", asset: "token", strategy: "bid_ask", binMove: 10, movePct: 10, anchors: { token: -208 }, wallet: "W1", pool: "P", name: "GOAT-SOL" });
  const calls = [];
  let col = -211;
  const deps = {
    notify: async () => {},
    keypairFor: () => ({ publicKey: "k" }),
    activeBinOf: async () => ({ binId: col, spacing: 256 }),
    flip: async (a) => { calls.push(col); return { success: true, kind: "pro", activeBin: col, activeTick: col * 256, range: [col * 256 + 256, -53248], ranges: 8, remove_txs: ["r"], add_txs: ["a"], plan: { binIds: [1] } }; },
  };
  await menu.runAutoFlips(deps);
  assert.equal(calls.length, 0, "3 columns = -7.5%: wait");
  col = -212;
  await menu.runAutoFlips(deps);
  assert.deepEqual(calls, [-212], "4 columns = -9.7%: flip (old bin rule needed -218 = -23%)");
  assert.equal(auto.getAutoCfg(A).anchors.token, -212);
  auto.removeAutoCfg(A);
});

test("auto view: Pro shows Price movement in %, classic keeps Bin movement", () => {
  const pro = menu.autoView(A, { asset: "token", strategy: "bid_ask", binMove: 10, movePct: 10, enabled: true, kind: "pro", anchors: { token: -208 } }, "pro", 256);
  assert.equal(pro.rows[2][0].text, "Price movement · 10%");
  assert.equal(pro.rows[2][0].callback_data, `fa:pm:${A}`);
  assert.ok(pro.text.includes("next flip when price drops 9.7% from the last flip"), pro.text);
  assert.ok(!/bin|kolom|column/i.test(pro.text.split("\n").slice(3, -1).join("\n")), "no bin/column jargon on Pro");
  const dlmm = menu.autoView(A, { asset: "token", strategy: "bid_ask", binMove: 10, movePct: 10, enabled: false }, "dlmm");
  assert.equal(dlmm.rows[2][0].text, "Bin movement · 10");
  for (const b of [...pro.rows.flat(), ...dlmm.rows.flat()]) assert.ok(Buffer.byteLength(b.callback_data) <= 64, b.callback_data);
});

test("flip re-add: retries a moved price ('insufficient funds'), keeps everything on the first two tries", async () => {
  const { flipAddAmount, isInsufficientFunds, FLIP_ADD_ATTEMPTS } = await import("../engine/dlmm.js");
  const amt = 11779300691n; // real 5HpBQSjs withdraw, bin step 80
  assert.equal(flipAddAmount(amt, 80, 1), amt);
  assert.equal(flipAddAmount(amt, 80, 2), amt);
  assert.equal(flipAddAmount(amt, 80, 3), (amt * 9920n) / 10000n, "1 bin step of headroom");
  assert.equal(flipAddAmount(amt, 80, 4), (amt * 9840n) / 10000n);
  assert.ok(FLIP_ADD_ATTEMPTS >= 3);
  const real = new Error("Simulation failed. \nMessage: Transaction simulation failed: Error processing Instruction 6: custom program error: 0x1. \nLogs: \n[\n  \"Program log: Instruction: RebalanceLiquidity\",\n  \"Program log: Instruction: TransferChecked\",\n  \"Program log: Error: insufficient funds\"\n]");
  assert.equal(isInsufficientFunds(real), true);
  assert.equal(isInsufficientFunds(new Error("custom program error: 0x1771")), false);
});

test("🔁 Add ulang: half-done flip shows the button, readd puts it back and turns Auto on again", async () => {
  const { getResume } = await import("../bot/flip-resume.js");
  const resume = { kind: "dlmm", side: "token", mint: "M", amount: "11779300691", fromBinId: -370, toBinId: -350 };
  auto.setAutoCfg(A, { enabled: true, anchors: { token: -500 }, wallet: "W1", pool: "P", name: "2027-SOL", kind: "dlmm", strategy: "bid_ask" });
  const notes = [];
  await menu.runAutoFlips({ notify: async (t, rows) => notes.push({ t, rows }), keypairFor: () => ({}), activeBinOf: async () => ({ binId: -520 }),
    flip: async () => ({ success: false, partial: true, resume, error: "insufficient funds", remove_txs: ["r"], add_txs: [] }) });
  assert.equal(auto.getAutoCfg(A).enabled, false);
  assert.equal(notes.at(-1).rows[0][0].text, "🔁 Add ulang");
  assert.equal(notes.at(-1).rows[0][0].callback_data, `flip:r:${A}`);
  assert.ok(Buffer.byteLength(`flip:r:${A}`) <= 64);
  assert.deepEqual(getResume(A).resume, resume, "survives a restart (file)");
  assert.equal(getResume(A).auto, true);
  // No resume = no button (old engines / nothing left in wallet).
  auto.setAutoCfg(A, { enabled: true, anchors: { token: -500 } });
  await menu.runAutoFlips({ notify: async (t, rows) => notes.push({ t, rows }), keypairFor: () => ({}), activeBinOf: async () => ({ binId: -520 }),
    flip: async () => ({ success: false, partial: true, error: "x", remove_txs: ["r"], add_txs: [] }) });
  assert.deepEqual(notes.at(-1).rows, []);
});

test("flip leftover: price one bin up while the add lands leaves ~1 bin step in the wallet, which is topped up", async () => {
  const { flipLeftover } = await import("../engine/dlmm.js");
  // Real PS3 flip QQia5CGj: 253957601226 out, add built at -554 landed at -553 (bin step 100) -> 2514596668 left.
  assert.equal(flipLeftover({ have: 2514596668n, baseline: 0n, amount: 253957601226n, side: "token" }), 2514596668n);
  assert.equal(flipLeftover({ have: 174n, baseline: 0n, amount: 253957601226n, side: "token" }), 0n, "dust is not worth a tx");
  assert.equal(flipLeftover({ have: 5_000_000_000n, baseline: 5_000_000_000n, amount: 1000n, side: "token" }), 0n, "tokens bos already held are never touched");
  assert.equal(flipLeftover({ have: 1_001_000_000n, baseline: 1_000_000_000n, amount: 9_000_000_000n, side: "sol" }), 0n, "under 0.002 SOL + 0.1% stays");
});

test("flip result: tx as short links, name escaped, auto notif gets 📊 Positions", async () => {
  const { resultText } = await import("../bot/flip-menu.js");
  const ok = resultText("A<B-SOL", "token", "spot", { success: true, range: [1, 5], activeBin: 3, remove_txs: ["R1"], add_txs: ["D1", "D2"] });
  assert.match(ok, /^✅ Withdraw &amp; Add success · A&lt;B-SOL\n/);
  // one link per step: withdraw (last remove tx) · add (last add tx)
  assert.match(ok, /\nTx: <a href="https:\/\/solscan\.io\/tx\/R1">withdraw<\/a> · <a href="https:\/\/solscan\.io\/tx\/D2">add<\/a>$/);
  assert.equal(ok.match(/<a /g).length, 2);
  assert(!/^https:/m.test(ok), "no bare URL line");
  const part = resultText("X", "sol", "spot", { success: false, partial: true, error: "a<b", remove_txs: ["R1"] });
  assert.match(part, /add gagal: a&lt;b/);
  assert.match(part, /Tx: <a href="https:\/\/solscan\.io\/tx\/R1">withdraw<\/a>/);
});

test("flip re-add covers the whole side of the position (no empty bins at the edge)", () => {
  // Real case SF-SOL: position -622..-500, token bins -526..-501, bin -500 empty (SOL deploy ended at the active bin)
  assert.deepEqual(flipAddRange({ side: "token", fromBinId: -526, toBinId: -501, lower: -622, upper: -500 }), { fromBinId: -526, toBinId: -500 });
  assert.deepEqual(flipAddRange({ side: "sol", fromBinId: -600, toBinId: -530, lower: -622, upper: -500 }), { fromBinId: -622, toBinId: -530 });
  // unknown edges: keep the old range
  assert.deepEqual(flipAddRange({ side: "token", fromBinId: 1, toBinId: 5, lower: null, upper: null }), { fromBinId: 1, toBinId: 5 });
});
