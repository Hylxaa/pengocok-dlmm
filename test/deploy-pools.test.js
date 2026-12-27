import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
process.env.STORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "deploypools-"));
const { rankPools, compactUsd, poolListHtml, poolButtons } = await import("../bot/deploy.js");

const M = "5UPrufCVfQRnBzpsUxzBmG9iCWLRmhM9VU1UHKJdhdqC";
const P = (pool, tvl, extra = {}) => ({ pool, name: "PLAY-SOL", tvl, token_x: { mint: M }, token_y: { mint: "So11111111111111111111111111111111111111112" }, ...extra });

test("sorts by TVL largest first and drops pools without the token", () => {
  const r = rankPools([P("a", 9), P("b", 10688), P("c", 500), { ...P("x", 1e9), token_x: { mint: "Other" }, token_y: { mint: "Other2" } }], M);
  assert.deepEqual(r.map((p) => p.pool), ["b", "c", "a"]);
});

test("compact USD like the reference", () => {
  assert.equal(compactUsd(10688.25), "$10.7K");
  assert.equal(compactUsd(8.6), "$9");
  assert.equal(compactUsd(1_250_000), "$1.3M");
  assert.equal(compactUsd(0), "-");
  assert.equal(compactUsd(0.00003), "<$1");
});

const classic = [P("Cls1", 10688, { kind: "dlmm", bin_step: 100, fee_pct: 2, volume_24h: 39700 }), P("Cls2", 9, { kind: "dlmm", bin_step: 20, fee_pct: 0.2 })];
const pro = [P("Pro1", 1807, { kind: "pro", tick_spacing: 128, fee_pct: 1.5, volume_24h: 12700 })];

test("pool buttons: DLMM always left, Pro always right, '—' filler keeps the columns", () => {
  const html = poolListHtml(classic, pro);
  assert.ok(html.indexOf("📊 <b>DLMM</b>") < html.indexOf("⚡ <b>DLMM Pro</b>"));
  const rows = poolButtons(classic, pro);
  assert.deepEqual(rows[0].map((b) => b.text), ["1. PLAY-SOL (bin 100)", "3. PLAY-SOL (tick 128)"]);
  assert.deepEqual(rows[0].map((b) => b.callback_data), ["dep:pool:Cls1", "dep:pool:Pro1"]);
  // Pro side ran out: DLMM pool 2 stays left, a "—" filler holds the right column
  assert.deepEqual(rows[1].map((b) => b.text), ["2. PLAY-SOL (bin 20)", "—"]);
  assert.equal(rows[1][1].callback_data, "dep:nop");
  // GOAT case: 1 DLMM, 3 Pro -> Pro stays on the right for every row
  const goat = poolButtons([classic[0]], [pro[0], { ...pro[0], pool: "Pro2" }, { ...pro[0], pool: "Pro3" }]);
  assert.deepEqual(goat.slice(0, 3).map((r) => r.map((b) => b.callback_data)),
    [["dep:pool:Cls1", "dep:pool:Pro1"], ["dep:nop", "dep:pool:Pro2"], ["dep:nop", "dep:pool:Pro3"]]);
  // only one kind: single column, no fillers
  assert.ok(poolButtons([], pro).slice(0, -1).every((r) => r.length === 1 && r[0].callback_data !== "dep:nop"));
  assert.deepEqual(rows.at(-1).map((b) => b.callback_data), ["menu", "dep"]);
  for (const r of rows) for (const b of r) assert.ok(Buffer.byteLength(b.callback_data) <= 64);
});

test("pool card renders a PNG for both columns, and for one empty side", async () => {
  const { renderPoolCard } = await import("../bot/pool-card.js");
  for (const [c, p] of [[classic, pro], [[], pro], [classic, []]]) {
    const png = renderPoolCard(c, p, { token: "PLAY" });
    assert.equal(png.subarray(1, 4).toString(), "PNG");
  }
});

test("'<$1' is escaped and only b/i tags remain", () => {
  const html = poolListHtml([], [P("p", 0.00003, { kind: "pro", tick_spacing: 256, fee_pct: 5 })], ["Pro: <timeout>"]);
  assert.match(html, /TVL <b>&lt;\$1<\/b>/);
  assert.match(html, /Tidak ada pool DLMM<\/i>/);
  for (const m of html.matchAll(/<(\/?)([^>\s]*)/g)) assert.ok(["b", "i"].includes(m[2]), `bad tag <${m[1]}${m[2]}`);
});

test("pool details: fee token mode label + 24h fees in the text list", async () => {
  const { feeModeLabel } = await import("../bot/pool-card.js");
  assert.equal(feeModeLabel({ collect_fee_mode: 0 }), "Base + Quote");
  assert.equal(feeModeLabel({ collect_fee_mode: 1, token_y: { symbol: "SOL" } }), "Quote only (SOL)");
  assert.equal(feeModeLabel({}), null, "unknown mode shows nothing instead of guessing");
  const html = poolListHtml([P("a", 5000, { bin_step: 100, fee_pct: 2, volume_24h: 4537, fees_24h: 258, collect_fee_mode: 1, token_y: { symbol: "SOL" } })], []);
  assert.match(html, /Quote only \(SOL\)/);
  assert.match(html, /Fee 24h <b>\$258<\/b>/);
});
