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
  assert.ok(html.indexOf("DLMM · bin") < html.indexOf("DLMM PRO · tick"));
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

test("'<$1' is escaped and only b/i/pre tags remain", () => {
  const html = poolListHtml([], [P("p", 0.00003, { kind: "pro", tick_spacing: 256, fee_pct: 5 })], ["Pro: <timeout>"]);
  assert.match(html, /&lt;\$1/);
  assert.match(html, /Tidak ada pool DLMM\n/);
  for (const m of html.matchAll(/<(\/?)([^>\s]*)/g)) assert.ok(["b", "i", "pre"].includes(m[2]), `bad tag <${m[1]}${m[2]}`);
});


test("pool table: one row per pool, fee mode in the header or Q per row, columns never touch", async () => {
  const { feeModeLabel } = await import("../bot/pool-card.js");
  assert.equal(feeModeLabel({ collect_fee_mode: 0 }), "Base + Quote");
  assert.equal(feeModeLabel({ collect_fee_mode: 1, token_y: { symbol: "SOL" } }), "Quote only (SOL)");
  assert.equal(feeModeLabel({}), null, "unknown mode shows nothing instead of guessing");
  const one = poolListHtml([P("a", 208, { name: "GOAT-SOL", bin_step: 125, fee_pct: 5, volume_24h: 4537, fees_24h: 257, collect_fee_mode: 0 })], []);
  assert.match(one, /Pilih pool<\/b> · <b>GOAT-SOL<\/b>/);
  assert.match(one, /Fee masuk: <b>Base \+ Quote<\/b>/);
  const table = one.match(/<pre>([\s\S]*)<\/pre>/)[1].split("\n");
  assert.equal(table[0].replace(/\s+/g, " ").trim(), "# Step Fee TVL Vol24 Fee24");
  assert.equal(table.find((l) => l.startsWith("1.")).replace(/\s+/g, " ").trim(), "1. 125 5% $208 $4.5K $257");
  const mk = (o) => P("m", 123456789, { name: "X-SOL", fee_pct: 0.25, volume_24h: 999e6, fees_24h: 12.3e6, collect_fee_mode: 0, token_y: { symbol: "SOL" }, ...o });
  const mixed = poolListHtml([mk({ bin_step: 100 }), mk({ bin_step: 80, name: "X-USDC", token_y: { symbol: "USDC" }, collect_fee_mode: 1 })], []);
  assert.match(mixed, /<b>Q<\/b> = fee cuma masuk USDC\. Tanpa Q = fee masuk token \+ USDC\./, "the Q legend says what Q means");
  const rows = mixed.match(/<pre>([\s\S]*)<\/pre>/)[1].split("\n");
  assert.ok(rows.some((l) => /^2\.Q +USDC +80 /.test(l)), "quote-only row tagged '2.Q', pair column shown when pairs differ");
  assert.ok(rows.some((l) => /^1\. +SOL +100 /.test(l)), "number has a dot after it");
  for (const l of rows) assert.ok([...l].length <= 42, `row fits a phone: ${l}`);
  assert.ok(!/\d%\$/.test(mixed), "fee and TVL never glued together");
});


