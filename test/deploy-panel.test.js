import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
process.env.STORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "deploypanel-"));
const d = await import("../bot/deploy.js");

const settings = { amountPresets: [1, 2, 4], binPresets: [20, 40, 69], rangePresets: [{ down: 30, up: 0 }, { down: 40, up: 0 }, { down: 50, up: 0 }] };
const pool = { pool: "Pool1", name: "TAPP-SOL", bin_step: 100, fee_pct: 2, tvl: 11600 };

test("bin <-> % follows the pool bin step", () => {
  // bin step 100 = 1% per bin: 40 bins down = 1 - 1.01^-40 = 32.8%
  assert.equal(d.pctForBins(40, 100).toFixed(1), "32.8");
  assert.equal(d.binsForPct(30, 100), 36);
  // a wider bin step needs fewer bins for the same %
  assert.ok(d.binsForPct(30, 250) < d.binsForPct(30, 100));
  assert.equal(d.binsForPct(100, 100), null);
  assert.equal(d.pctForBins(40, 0), null);
});

test("panel shows strategy, amount, range in one message", () => {
  const html = d.panelHtml({ pool, strategy: "bid_ask", amount_sol: 2, range: { type: "pct", pct: 30, up: 0 } }, settings);
  assert.match(html, /Strategi · <b>Bid-Ask<\/b>/);
  assert.match(html, /Amount · <b>2 SOL<\/b>/);
  assert.match(html, /Range · <b>-30% ≈ 36 bin<\/b>/);
  assert.doesNotMatch(html, /Bin → %|% → bin/);
});

test("buttons: strategy, amount, ONE range row (% + bins in the same button), custom marked", () => {
  const rows = d.panelButtons({ pool, strategy: "spot", amount_sol: 2, range: { type: "pct", pct: 40, up: 0 } }, settings);
  assert.equal(rows.length, 6); // strategy, amount, range, preset, lanjut, back
  assert.deepEqual(rows[3].map((b) => b.callback_data), ["dep:ps"]);
  assert.deepEqual(rows[0].map((b) => b.text), ["✅ Spot", "Bid-Ask", "Curve"]);
  assert.deepEqual(rows[1].map((b) => b.text), ["1 SOL", "✅ 2 SOL", "4 SOL", "✏️ SOL"]);
  // bin step 100: -30% = 36 bin, -40% = 52, -50% = 70
  assert.deepEqual(rows[2].map((b) => b.text), ["-30% · 36b", "✅ -40% · 52b", "-50% · 70b", "✏️ Range"]);
  assert.deepEqual(rows[2].map((b) => b.callback_data), ["dep:rg:0", "dep:rg:1", "dep:rg:2", "dep:rg:c"]);
  assert.deepEqual(rows.slice(-2).flat().map((b) => b.callback_data), ["dep:ok", "dep:back", "cancel"]);
  // custom values show on their own button
  const c = d.panelButtons({ pool, strategy: "curve", amount_sol: 0.75, range: { type: "pct", pct: 35, up: 5 } }, settings);
  assert.equal(c[1].at(-1).text, "✅ ✏️ 0.75");
  assert.equal(c[2].at(-1).text, "✅ ✏️ 35%");
  const b = d.panelButtons({ pool, strategy: "spot", amount_sol: 1, range: { type: "bin", bins: 40, up: 0 } }, settings);
  assert.equal(b[2].at(-1).text, "✅ ✏️ 40b");
  for (const r of c) for (const x of r) assert.ok(Buffer.byteLength(x.callback_data) <= 64);
});

test("custom range input: % or bins in one field", () => {
  assert.deepEqual(d.parseRange("35"), { type: "pct", pct: 35, up: 0 });
  assert.deepEqual(d.parseRange("35%"), { type: "pct", pct: 35, up: 0 });
  assert.deepEqual(d.parseRange("-35 5"), { type: "pct", pct: 35, up: 5 });
  assert.deepEqual(d.parseRange("40b"), { type: "bin", bins: 40, up: 0 });
  assert.deepEqual(d.parseRange("40 bin"), { type: "bin", bins: 40, up: 0 });
  assert.deepEqual(d.parseRange("40b 5"), { type: "bin", bins: 40, up: 5 });
  assert.deepEqual(d.parseRange("-70%"), { type: "pct", pct: 70, up: 0 });
  assert.deepEqual(d.parseRange("-70% +5"), { type: "pct", pct: 70, up: 5 });
  assert.deepEqual(d.parseRange("-40b +5"), { type: "bin", bins: 40, up: 5 });
  assert.equal(d.parseRange("100"), null);
  assert.equal(d.parseRange("0b"), null);
  assert.equal(d.parseRange("abc"), null);
});

test("custom input parsing", () => {
  assert.equal(d.parseAmount("0,75"), 0.75);
  assert.equal(d.parseAmount("abc"), null);
  assert.deepEqual(d.parseBins("40"), { below: 40, up: 0 });
  assert.deepEqual(d.parseBins("40 5"), { below: 40, up: 5 });
  assert.equal(d.parseBins("0"), null);
  assert.deepEqual(d.parsePct("35%"), { down: 35, up: 0 });
  assert.deepEqual(d.parsePct("-35 5"), { down: 35, up: 5 });
  assert.equal(d.parsePct("100"), null);
});

test("range maps to the same deploy params the old flow used", () => {
  assert.deepEqual(d.rangeParams({ type: "bin", bins: 40, up: 5 }), { bins_below: 40, bins_above: 5, downside_pct: undefined, upside_pct: undefined });
  assert.deepEqual(d.rangeParams({ type: "pct", pct: 30, up: 0 }), { bins_below: undefined, bins_above: undefined, downside_pct: 30, upside_pct: 0 });
});

test("DLMM Pro: 1 bin = 1 tick column, panel and engine agree on the range", async () => {
  const { proDeployRange, proPctForColumns } = await import("../engine/dlmmPro.js");
  const pro = { kind: "pro", pool: "P", name: "GOAT-SOL", tick_spacing: 256, fee_pct: 2, tvl: 6300 };
  const step = d.stepBps(pro); // 1.0001^256 - 1 = 2.59% per column
  assert.equal((step / 100).toFixed(2), "2.59");
  // -30% -> same column count in the panel and in the engine
  const cols = d.binsForPct(30, step);
  const r = proDeployRange({ cur: -56465, spacing: 256, downside_pct: 30 });
  assert.equal(r.columns, cols);
  assert.equal(r.upper, Math.floor(-56465 / 256) * 256); // ends right under the active column
  assert.equal(r.upper - r.lower, cols * 256);
  assert.ok(proPctForColumns(r.columns, 256) >= 30);
  // bin input = columns
  assert.deepEqual(proDeployRange({ cur: -56465, spacing: 128, columns: 10 }).columns, 10);
  assert.throws(() => proDeployRange({ cur: 0, spacing: 1, downside_pct: 100 }));
  const html = d.panelHtml({ pool: pro, strategy: "bid_ask", amount_sol: 1, range: { type: "pct", pct: 30, up: 0 } },
    { amountPresets: [1], binPresets: [20], rangePresets: [{ down: 30, up: 0 }] });
  assert.match(html, /DLMM Pro · Tick spacing <b>256<\/b> \(1 bin = 2\.6%\)/);
  assert.match(html, new RegExp(`-30% ≈ ${cols} bin`));
  const btn = d.panelButtons({ pool: pro, strategy: "spot", amount_sol: 1, range: { type: "pct", pct: 30, up: 0 } },
    { amountPresets: [1], binPresets: [20], rangePresets: [{ down: 30, up: 0 }] });
  assert.equal(btn[2][0].text, `✅ -30% · ${cols}b`);
});

test("Pro add retries only on 'account not visible yet' errors", async () => {
  const { isNotVisibleYet, waitForProAccount } = await import("../engine/dlmmPro.js");
  const { PublicKey } = await import("@solana/web3.js");
  const live = { message: "Simulation failed. custom program error: 0xbbf", logs: ["AnchorError caused by account: position. Error Code: AccountOwnedByWrongProgram."] };
  assert.equal(isNotVisibleYet(live), true);
  assert.equal(isNotVisibleYet({ message: "insufficient lamports" }), false);
  // rotating RPCs: system-owned (stale), then Pro-owned 3x in a row
  const PRO = new PublicKey("dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n");
  const SYS = new PublicKey("11111111111111111111111111111111");
  const seq = [SYS, PRO, SYS, PRO, PRO, PRO];
  let i = 0;
  const conn = { getAccountInfo: async () => ({ owner: seq[Math.min(i++, seq.length - 1)] }) };
  assert.equal(await waitForProAccount(conn, PRO, { delayMs: 1, timeoutMs: 2000 }), true);
  assert.equal(i, 6); // needed 3 consecutive Pro reads
  const never = { getAccountInfo: async () => ({ owner: SYS }) };
  assert.equal(await waitForProAccount(never, PRO, { delayMs: 1, timeoutMs: 30 }), false);
});

test("confirm screen time is WIB", () => {
  assert.equal(d.wibTime(new Date("2026-12-26T00:05:09Z")), "07:05:09");
});

test("Pro layers = Meteora web code (ported), Bid-Ask matches the on-chain web position 5iReEL", async () => {
  const { meteoraProLayers } = await import("../engine/dlmmPro.js");
  const sqrtAt = (t) => 1.0001 ** (t / 2);
  const pool = { tickCurrentId: -51100, tickSpacing: 256, sqrtPrice: sqrtAt(-51100) };
  const L = (strategy, lower = -62208, upper = -51200) => meteoraProLayers({ strategy, pool, lower, upper, sqrtAt });
  // decoded from Meteora web tx 5e89pMJP… open_position params (8 ranges, shared bottom)
  const meteora = [[-62208, -51200], [-62208, -52480], [-62208, -53760], [-62208, -55040],
    [-62208, -56320], [-62208, -57600], [-62208, -58880], [-62208, -60160]];
  const ba = L("bid_ask");
  assert.deepEqual(ba.map((r) => [r.tickLowerId, r.tickUpperId]), meteora);
  assert.ok(ba.every((r) => r.weight === 1));
  // Curve: 8 ranges sharing the top (deepest at price)
  const cu = L("curve");
  assert.equal(cu.length, 8);
  assert.ok(cu.every((r) => r.tickUpperId === -51200 && r.weight === 1));
  assert.equal(cu[0].tickLowerId, -62208);
  // Spot: one range
  assert.deepEqual(L("spot").map((r) => [r.tickLowerId, r.tickUpperId]), [[-62208, -51200]]);
  // Wave: height profile 8,8,7,7,6,6,5,5,4… over 16 edges, tallest far from price
  const wv = L("wave");
  const depth = (t) => wv.filter((r) => r.tickLowerId <= t && t < r.tickUpperId).reduce((a, r) => a + r.weight, 0);
  assert.ok(depth(-62208) > depth(-51456), "deeper far from price");
  assert.ok(wv.every((r) => Number.isInteger(r.weight) && r.weight >= 1 && r.weight <= 255));
  assert.ok(wv.length <= 45);
  assert.equal(Math.min(...wv.map((r) => r.tickLowerId)), -62208);
  assert.equal(Math.max(...wv.map((r) => r.tickUpperId)), -51200);
  // narrow range: fewer Bid-Ask ranges, never above 8
  assert.ok(L("bid_ask", -768 - 51200, -51200).length <= 3);
});

test("Wave button only on DLMM Pro pools", () => {
  const st = { amountPresets: [1], binPresets: [20], rangePresets: [{ down: 30, up: 0 }] };
  const base = { strategy: "spot", amount_sol: 1, range: { type: "pct", pct: 30, up: 0 } };
  assert.deepEqual(d.panelButtons({ ...base, pool }, st)[0].map((b) => b.text), ["✅ Spot", "Bid-Ask", "Curve"]);
  const pro = { kind: "pro", pool: "P", name: "X-SOL", tick_spacing: 256, fee_pct: 1, tvl: 1 };
  assert.deepEqual(d.panelButtons({ ...base, pool: pro, strategy: "wave" }, st)[0].map((b) => b.text), ["Spot", "Bid-Ask", "Curve", "✅ Wave"]);
});

test("preset editor changes which amount / range buttons the panel shows", () => {
  assert.deepEqual(d.parseAmountPresets("0.5 1 2"), [0.5, 1, 2]);
  assert.deepEqual(d.parseAmountPresets("0,5 1 1 3 sol"), [0.5, 1, 3]);
  assert.equal(d.parseAmountPresets("1 2 3 4 5"), null);
  assert.equal(d.parseAmountPresets("abc"), null);
  assert.deepEqual(d.parseRangePresets("-30% -50% -70%"), [{ down: 30, up: 0 }, { down: 50, up: 0 }, { down: 70, up: 0 }]);
  assert.deepEqual(d.parseRangePresets("20 -40%+5"), [{ down: 20, up: 0 }, { down: 40, up: 5 }]);
  assert.equal(d.parseRangePresets("-100%"), null);
  assert.equal(d.parseRangePresets("-10 -20 -30 -40 -50"), null);
  // panel shows the new presets
  const st = { amountPresets: [0.5, 1, 2], binPresets: [20], rangePresets: d.parseRangePresets("-30% -50% -70%") };
  const rows = d.panelButtons({ pool, strategy: "spot", amount_sol: 0.5, range: { type: "pct", pct: 70, up: 0 } }, st);
  assert.deepEqual(rows[1].map((b) => b.text), ["✅ 0.5 SOL", "1 SOL", "2 SOL", "✏️ SOL"]);
  assert.deepEqual(rows[2].map((b) => b.text), ["-30% · 36b", "-50% · 70b", "✅ -70% · 121b", "✏️ Range"]);
  const v = d.presetView(st, pool);
  assert.match(v.text, /Amount · <b>0\.5 SOL · 1 SOL · 2 SOL<\/b>/);
  assert.match(v.text, /-30% \(36b\) · -50% \(70b\) · -70% \(121b\)/);
  assert.deepEqual(v.rows.flat().map((b) => b.callback_data), ["dep:ps:a", "dep:ps:r", "dep:edit"]);
});

test("Pro deploy re-quotes when the price moved into the range (ExceededSlippage 0x1783)", async () => {
  const { isPriceMoved, retryOnPriceMove } = await import("../engine/dlmmPro.js");
  const live = Object.assign(new Error("Simulation failed. custom program error: 0x1783"),
    { logs: ["AnchorError thrown in programs/dlmm-pro/src/utils/token.rs:175. Error Code: ExceededSlippage. Error Number: 6019."] });
  assert.equal(isPriceMoved(live), true);
  assert.equal(isPriceMoved(new Error("insufficient lamports")), false);
  // price moved twice, third quote lands
  const seen = [];
  const out = await retryOnPriceMove(async (n) => { seen.push(n); if (n < 3) throw live; return "OK"; }, { delayMs: 1 });
  assert.equal(out, "OK");
  assert.deepEqual(seen, [1, 2, 3]);
  // gives up after 3 attempts
  let n = 0;
  await assert.rejects(retryOnPriceMove(async () => { n++; throw live; }, { delayMs: 1 }), /0x1783/);
  assert.equal(n, 3);
  // other errors and a position left on-chain are never retried
  let m = 0;
  await assert.rejects(retryOnPriceMove(async () => { m++; throw new Error("insufficient lamports"); }, { delayMs: 1 }), /insufficient/);
  assert.equal(m, 1);
  let k = 0;
  const open = Object.assign(new Error("0x1783"), { positionLeftOpen: true });
  await assert.rejects(retryOnPriceMove(async () => { k++; throw open; }, { delayMs: 1 }));
  assert.equal(k, 1);
});

test("presets: -30% and -30% +5% are different buttons, only the exact one is marked", () => {
  const st = { amountPresets: [1], binPresets: [20], rangePresets: d.parseRangePresets("-30% -30%+5") };
  assert.deepEqual(st.rangePresets, [{ down: 30, up: 0 }, { down: 30, up: 5 }]);
  const rows = d.panelButtons({ pool, strategy: "spot", amount_sol: 1, range: { type: "pct", pct: 30, up: 5 } }, st);
  assert.deepEqual(rows[2].map((b) => b.text), ["-30% · 36b", "✅ -30% +5% · 36b", "✏️ Range"]);
  const plain = d.panelButtons({ pool, strategy: "spot", amount_sol: 1, range: { type: "pct", pct: 30, up: 0 } }, st);
  assert.deepEqual(plain[2].map((b) => b.text), ["✅ -30% · 36b", "-30% +5% · 36b", "✏️ Range"]);
  // a custom range that only shares the down value is not a preset
  const custom = d.panelButtons({ pool, strategy: "spot", amount_sol: 1, range: { type: "pct", pct: 30, up: 9 } }, st);
  assert.equal(custom[2].filter((b) => b.text.startsWith("✅")).length, 1);
  assert.equal(custom[2].at(-1).text, "✅ ✏️ 30%");
});

test("Settings and the deploy panel use the same preset parsers (legacy 30/5 still works)", async () => {
  const p = await import("../bot/presets.js");
  assert.equal(p.parseAmountPresets, d.parseAmountPresets);
  assert.equal(p.parseRangePresets, d.parseRangePresets);
  assert.deepEqual(p.parseRangePresets("5/3 10/3"), [{ down: 5, up: 3 }, { down: 10, up: 3 }]);
  assert.equal(p.parseRangePresets("1 2 3 4 5"), null);
  assert.equal(p.parseAmountPresets("1 2 3 4 5"), null);
  assert.equal(p.rangePresetLabel({ down: 30, up: 0 }), "-30%");
  assert.equal(p.rangePresetLabel({ down: 30, up: 5 }), "-30% +5%");
  const src = (await import("node:fs")).readFileSync(new URL("../bot/settings.js", import.meta.url), "utf8");
  assert.match(src, /parseAmountPresets,/);
  assert.match(src, /parseRangePresets,/);
});

test("Pro deploy cleanup: 'already closed' without a close tx is NOT proof the rent came back", async () => {
  const { closeEmptyPro } = await import("../engine/dlmmPro.js");
  const { PublicKey } = await import("@solana/web3.js");
  const pos = new PublicKey("HuME1BD9uAfef8pqHzxdnWdV2kZMc9c8j6LGAcidwDM7");
  const PRO = new PublicKey("dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n");
  const gone = { getAccountInfo: async () => null };
  const stays = { getAccountInfo: async () => ({ owner: PRO }) };
  let seenConn = null;
  // lagging RPC: close sees no position, sends nothing
  assert.equal(await closeEmptyPro({ conn: gone, position: pos, pool_address: "P", close: async () => ({ success: true, already_closed: true, close_txs: [] }), delayMs: 1 }), false);
  // real close tx + account gone -> true, and close ran on the caller's pinned conn
  assert.equal(await closeEmptyPro({ conn: gone, position: pos, pool_address: "P", close: async (a) => { seenConn = a.conn; return { success: true, close_txs: ["SIG"] }; }, delayMs: 1 }), true);
  assert.equal(seenConn, gone);
  // close tx landed but the account still reads -> not proven
  assert.equal(await closeEmptyPro({ conn: stays, position: pos, pool_address: "P", close: async () => ({ success: true, close_txs: ["SIG"] }), delayMs: 1 }), false);
  // close failed / threw -> false
  assert.equal(await closeEmptyPro({ conn: gone, position: pos, pool_address: "P", close: async () => ({ success: false, error: "x" }), delayMs: 1 }), false);
  assert.equal(await closeEmptyPro({ conn: gone, position: pos, pool_address: "P", close: async () => { throw new Error("boom"); }, delayMs: 1 }), false);
});

test("deploy never retries or reports 'nothing opened' when a send may have landed", async () => {
  const { isPreflightReject, retryOnPriceMove } = await import("../engine/dlmmPro.js");
  // preflight rejections never reached the chain
  assert.equal(isPreflightReject(new Error("Simulation failed. custom program error: 0x1783")), true);
  // confirm timeout / expired blockhash may have landed
  assert.equal(isPreflightReject(new Error("Transaction was not confirmed in 30.00 seconds")), false);
  assert.equal(isPreflightReject(new Error("Signature 5x has expired: block height exceeded.")), false);
  // a flagged (maybe-landed) error is not retried even if it mentions 0x1783
  let n = 0;
  const e = Object.assign(new Error("ExceededSlippage 0x1783 then confirm timeout"), { positionLeftOpen: true });
  await assert.rejects(retryOnPriceMove(async () => { n++; throw e; }, { delayMs: 1 }));
  assert.equal(n, 1);
});

test("Pro deploy cleanup only sends a bare close_position (no withdraw), never closePositionPro", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../engine/dlmmPro.js", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("async function openThenAdd"), src.indexOf("export function isPreflightReject"));
  assert.match(body, /closeIfEmptyPro\(/);
  assert.doesNotMatch(body, /closePositionPro\(/, "cleanup must not withdraw liquidity");
  const ce = src.slice(src.indexOf("export async function closeIfEmptyPro"), src.indexOf("export async function closeEmptyPro"));
  assert.doesNotMatch(ce, /removeLiquidity|claimFee/, "bare close only: the program rejects it when not empty");
});

test("a tx that landed with ExceededSlippage is a clean failure: re-quoted, never 'maybe opened' (real 2qoTfmG4)", async () => {
  const { isLandedFailure, isPreflightReject, isPriceMoved, retryOnPriceMove } = await import("../engine/dlmmPro.js");
  const real = new Error('Transaction 2qoTfmG4GrByLnFrGZ9TdWLCS8Vj2PkyYDELXpTC84s1BpwKBZvJ1fGPu8vrsXXmQFPz4STZ2z5whB4oWnk3kfvp resulted in an error. \nStatus: ({"err":{"InstructionError":[5,{"Custom":6019}]}}). \nCatch the SendTransactionError and call getLogs() on it for full details.');
  assert.equal(isPreflightReject(real), false);
  assert.equal(isLandedFailure(real), true, "landed + rejected = atomic, nothing opened");
  assert.equal(isPriceMoved(real), true, "Custom 6019 = ExceededSlippage");
  let n = 0;
  assert.equal(await retryOnPriceMove(async () => { if (++n < 2) throw real; return "OK"; }, { delayMs: 1 }), "OK");
  assert.equal(n, 2);
  // timeouts / expired stay uncertain
  assert.equal(isLandedFailure(new Error("Transaction was not confirmed in 30.00 seconds")), false);
  assert.equal(isLandedFailure(new Error("Signature 5x has expired: block height exceeded.")), false);
  assert.equal(isPriceMoved(new Error('{"Custom":60190}')), false);
});

test("deploy panel shows the wallet balance and warns when it does not cover the amount", () => {
  const base = { pool, strategy: "spot", amount_sol: 5, range: { type: "pct", pct: 50, up: 0 } };
  const ok = d.panelHtml({ ...base, balance: { sol: 12.3456789 } }, settings);
  assert.match(ok, /👛 Balance · <b>12\.3457 SOL<\/b>/);
  assert.doesNotMatch(ok, /Kurang/);
  const low = d.panelHtml({ ...base, balance: { sol: 4.2 } }, settings);
  assert.match(low, /👛 Balance · <b>4\.2 SOL<\/b>/);
  const need = d.deployNeed(base);
  assert.ok(need > 5);
  assert.match(low, new RegExp(`Kurang <b>${String(Number((need - 4.2).toFixed(4)))} SOL</b>`));
  const none = d.panelHtml({ ...base, balance: null }, settings);
  assert.match(none, /Balance · <i>gagal dibaca<\/i>/);
});
