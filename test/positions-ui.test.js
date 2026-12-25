import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.STORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "dlmm-pos-"));
const pos = await import("../bot/positions.js");

const A = "AbXUsns6ktWpZmJs9DHRddPUjTN7L7VqHVsWhqAdtiLB";
const P = {
  position: A, pool: "AAdZBNZpGmfeHe98QM4wAmhahZ4STFvcpwbmC42Aca33", pair: "INSTAR-SOL",
  lower_bin: -599, upper_bin: -530, active_bin: -528, in_range: false,
  total_value_true_usd: 61.02, total_value_sol: 1.0001, pnl_true_usd: -0.03, pnl_pct: -0.04, pnl_sol: -0.0005,
  unclaimed_fees_true_usd: 0, unclaimed_fees_sol: 0, collected_fees_true_usd: 0, age_minutes: 1, sol_price_usd: 61,
};
const NOW = new Date("2026-12-24T23:27:23Z");

test("list card matches the reference layout", () => {
  const t = pos.listText([P], NOW);
  const lines = t.split("\n");
  assert.equal(lines[0], "📊 <b>Positions</b> · 1 terbuka · 🔴 1 OOR");
  assert.match(lines[1], /^━+$/);
  assert.equal(lines[2], " ├ 💵 Value · <b>$61.02</b>");
  assert.equal(lines[3], " ├ 🧾 Fees · <b>$0.00</b>");
  assert.equal(lines[4], " └ 📉 <b>-$0.03</b> (-0.05%)");
  assert.match(lines[5], /^─+$/);
  assert.equal(lines[6], "🚨 <b>1. INSTAR-SOL</b> · $61.02 · ▼ -0%");
  assert.equal(lines[7], "   🧾 $0.00 · ⏱ 1m");
  assert.equal(lines.at(-1), "🕐 <i>diperbarui 06:27:23 WIB</i>");
  const rows = pos.listButtons([P]).map((r) => r.map((b) => b.text));
  assert.deepEqual(rows, [["1. INSTAR-SOL"], ["🔄 Refresh", "🚀 Deploy"], ["⬅️ Menu"]]);
});

test("detail card matches the reference layout", () => {
  const lines = pos.detailText(P, NOW).split("\n");
  assert.ok(lines.filter((l) => /^─+$/.test(l)).length === 3, "three thin rules");
  assert.ok(!lines.join("\n").includes("<code>"), "no monospace font");
  assert.deepEqual(lines.filter((l) => !/^[━─]+$/.test(l)), [
    "📊 <b>INSTAR-SOL</b>",
    "💵 Value · <b>$61.02</b>",
    "   ≈ 1 SOL",
    "📉 PnL · <b>-$0.03</b> (-0.04%)",
    "   ≈ -0.0005 SOL",
    "🧾 Fees · <b>$0.00</b>",
    "   ≈ 0.0000 SOL",
    " ├ 📐 Bins: -599 → -530",
    " ├ 🎚️ Active: -528",
    " └ ▬▬▬▬▬▬▬▶\uFE0E🔴",
    " ├ 🎯 TP off",
    " ├ 🔴 SL off",
    " └ 🚨 OUT OF RANGE",
    " ├ 🔴 Out of range <b>2 bins</b> above the range",
    " ├ 💰 Fee terklaim · <b>$0.00</b>",
    " ├ ⏱ Umur · <b>1m</b>",
    " └ 📌 AbXU..tiLB",
    "🕐 <i>diperbarui 06:27:23 WIB</i>",
  ]);
});

test("detail buttons match the reference layout and fit Telegram limits", () => {
  const rows = pos.detailButtons(P);
  assert.deepEqual(rows.map((r) => r.map((b) => b.text)), [
    ["💸 Claim"], ["🚪 Exit", "🚪 Exit & Sell"], ["🔄 Reposition", "🔄 Flip", "More"],
    ["🎯 TP / SL", "🖼️ Card", "🙈 Private"], ["🌊 Meteora", "🔍 Solscan"], ["⬅️ List", "🔄 Refresh"],
  ]);
  assert.equal(rows[2][2].callback_data, `flip:m:${A}`);
  assert.equal(rows[4][0].url, "https://app.meteora.ag/dlmm/AAdZBNZpGmfeHe98QM4wAmhahZ4STFvcpwbmC42Aca33");
  assert.equal(rows[4][1].url, `https://solscan.io/account/${A}`);
  for (const b of rows.flat()) if (b.callback_data) assert.ok(Buffer.byteLength(b.callback_data) <= 64, b.callback_data);
  for (const b of pos.listButtons([P]).flat()) assert.ok(Buffer.byteLength(b.callback_data) <= 64);
});

test("range bar for in-range and below-range", () => {
  assert.equal(pos.rangeBar({ ...P, active_bin: -599 }), "🟢▬▬▬▬▬▬");
  assert.equal(pos.rangeBar({ ...P, active_bin: -530 }), "▬▬▬▬▬▬🟢");
  assert.equal(pos.rangeBar({ ...P, active_bin: -610 }), "🔴◀\uFE0E▬▬▬▬▬▬▬");
  assert.ok(pos.detailText({ ...P, active_bin: -560, in_range: true }, NOW).includes("🟢 In range · <b>30 bins</b> to upper, <b>39 bins</b> to lower"));
});

test("age formatting", () => {
  assert.equal(pos.formatAge(0), "0m");
  assert.equal(pos.formatAge(75), "1h 15m");
  assert.equal(pos.formatAge(1500), "1d 1h");
});
