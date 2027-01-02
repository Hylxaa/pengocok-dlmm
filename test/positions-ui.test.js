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
  assert.deepEqual(rows, [["1. INSTAR-SOL"], ["🔄 Refresh", "◎", "🚀 Deploy"], ["⬅️ Menu"]]);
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
    ["💸 Claim"], ["🚪 Exit", "🚪 Exit & Sell"], ["🔄 Reposition", "🔁 Withdraw & Add"],
    ["🎯 TP / SL", "🖼️ Card", "Private"], ["🌊 Meteora", "🔍 Solscan"], ["⬅️ List", "◎", "🔄 Refresh"],
  ]);
  assert.equal(rows[2][1].callback_data, `flip:m:${A}`);
  assert.ok(!rows.flat().some((b) => /Flip|More/.test(b.text)), "no Flip / More buttons");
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

test("SOL view: red in USD because SOL dropped, but green in SOL (IL check)", () => {
  // deposited 10 SOL at $70; SOL now $61, position worth 10.2 SOL incl. fees -> up in SOL, down in USD
  const p = { ...P, in_range: true, total_value_true_usd: 610.0, total_value_sol: 10.0, pnl_true_usd: -78.8, pnl_pct: -11.26,
    pnl_sol: 0.2, pnl_pct_sol: 2.0, unclaimed_fees_true_usd: 12.2, unclaimed_fees_sol: 0.2, collected_fees_true_usd: 0, collected_fees_sol: 0, sol_price_usd: 61 };
  const usd = pos.detailText(p, NOW, "usd").split("\n");
  assert.ok(usd.includes("📉 PnL · <b>-$78.80</b> (-11.26%)"));
  assert.ok(usd.includes("   ≈ 0.2000 SOL"), "USD view still shows the SOL line under PnL");
  const sol = pos.detailText(p, NOW, "sol").split("\n");
  assert.equal(sol[0], "📊 <b>INSTAR-SOL</b> · ◎ SOL");
  assert.ok(sol.includes("💵 Value · <b>10.0000 SOL</b>"));
  assert.ok(sol.includes("   ≈ $610.00"));
  assert.ok(sol.includes("📈 PnL · <b>+0.2000 SOL</b> (+2.00%)"), "green in SOL terms");
  assert.ok(sol.includes("   ≈ -$78.80"));
  assert.ok(sol.includes("🧾 Fees · <b>0.2000 SOL</b>"));
  assert.ok(sol.includes(" ├ 💰 Fee terklaim · <b>0.0000 SOL</b>"));
  // list: totals and per-position % switch unit too
  const lt = pos.listText([p], NOW, "sol").split("\n");
  assert.equal(lt[0], "📊 <b>Positions</b> · 1 terbuka · ◎ SOL");
  assert.equal(lt[2], " ├ 💵 Value · <b>10.0000 SOL</b>");
  assert.equal(lt[4], " └ 📈 <b>+0.2000 SOL</b> (+2.04%)");
  assert.equal(lt[6], "🟢 <b>1. INSTAR-SOL</b> · 10.0000 SOL · ▲ +2%");
  // toggle button text + callbacks
  assert.equal(pos.detailButtons(p, "sol").at(-1)[1].text, "$");
  assert.equal(pos.detailButtons(p, "usd").at(-1)[1].callback_data, `pos:u:${A}`);
  assert.equal(pos.listButtons([p], "sol")[1][1].callback_data, "pos:u");
  // % in SOL derived when the engine did not send pnl_pct_sol
  const { pnl_pct_sol, ...noPct } = p;
  assert.equal(Math.round(pos.pnlPctSol(noPct) * 100) / 100, 2.04);
});

test("unit choice is saved and defaults to USD", async () => {
  const { loadSettings, saveSettings } = await import("../store.js");
  assert.equal(pos.currentUnit(), "usd");
  const st = loadSettings(); st.pnlUnit = "sol"; saveSettings(st);
  assert.equal(pos.currentUnit(), "sol");
  st.pnlUnit = "usd"; saveSettings(st);
  assert.equal(pos.currentUnit(), "usd");
});

test("PnL card follows the ◎ / $ mode: SOL values, SOL win/lose, SOL %", async () => {
  // red in USD (SOL price fell), green in SOL
  const p = { ...P, in_range: true, total_value_true_usd: 610.0, total_value_sol: 10.0, pnl_true_usd: -78.8, pnl_pct: -11.26,
    pnl_sol: 0.2, pnl_pct_sol: 2.0, unclaimed_fees_true_usd: 12.2, unclaimed_fees_sol: 0.2, collected_fees_true_usd: 0, collected_fees_sol: 0.1, sol_price_usd: 61 };
  const s = await pos.cardData(p, { unit: "sol", candles: [] });
  assert.equal(s.unit, "sol");
  assert.equal(s.win, true, "green card in SOL mode");
  assert.equal(s.pnlSol, 0.2);
  assert.equal(s.pnlPct, 2.0);
  assert.equal(s.exitValueSol, 10.0);
  assert.equal(s.depositSol, 9.8);
  assert.ok(Math.abs(s.feesSol - 0.3) < 1e-9, "claimed + unclaimed in SOL");
  const u = await pos.cardData(p, { unit: "usd", candles: [] });
  assert.equal(u.unit, "usd");
  assert.equal(u.win, false, "red card in USD mode");
  assert.equal(u.pnlPct, -11.26);
  assert.equal(u.pnlUsd, -78.8);
});

test("Reposition button opens the reposition flow, not the 'soon' toast", () => {
  const rows = pos.detailButtons(P);
  assert.equal(rows[2][0].callback_data, `pos:rp:${A}`);
});

test("reposition side: above range = SOL goes below price, below range = token goes above", () => {
  assert.equal(pos.repositionSummary({ active_bin: -520, lower_bin: -599, upper_bin: -530 }, "bid_ask").side, "y");
  assert.equal(pos.repositionSummary({ active_bin: -610, lower_bin: -599, upper_bin: -530 }, null).side, "x");
  assert.equal(pos.repositionSummary({ active_bin: -610, lower_bin: -599, upper_bin: -530 }, null).strategy, null, "unknown strategy is not silently Spot");
  assert.equal(pos.repositionSummary({ active_bin: -560, lower_bin: -599, upper_bin: -530 }), null, "in range: nothing to do");
});

test("reposition summary follows the Positions in-range flag (Pro edge column = in range)", () => {
  assert.equal(pos.repositionSummary({ kind: "pro", in_range: true, active_tick: -51000, lower_tick: -53248, upper_tick: -51200 }), null);
  assert.equal(pos.repositionSummary({ kind: "pro", in_range: false, active_tick: -50000, lower_tick: -53248, upper_tick: -51200 }).side, "y");
  assert.equal(pos.repositionSummary({ kind: "pro", in_range: false, active_tick: -54000, lower_tick: -53248, upper_tick: -51200 }).side, "x");
});

test("exit and card read the position fresh from chain, not the cached screen", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../bot/positions.js", import.meta.url), "utf8");
  const body = (name) => src.slice(src.indexOf(`async function ${name}(`), src.indexOf("\n}\n", src.indexOf(`async function ${name}(`)));
  for (const fn of ["doExit", "confirmExit", "onCard"]) assert.ok(body(fn).includes("freshPosition(a)"), `${fn} uses a fresh snapshot`);
  assert.ok(body("freshPosition").includes("findPosition(a, true)"));
});

test("reposition plan: same width by default, % range converts per side, matches the engines", async () => {
  const pos = await import("../bot/positions.js");
  const { classicRepositionBins } = await import("../engine/dlmm.js");
  const { proRepositionTicks } = await import("../engine/dlmmPro.js");
  // Old position from the bug report: bins -623..-530 = 94 bins, price went above.
  const old = { kind: "dlmm", lower_bin: -623, upper_bin: -530, active_bin: -529, bin_step: 80 };
  assert.equal(pos.oldWidth(old), 94);
  const plan = pos.repositionPlan(old, "y", 94);
  const eng = classicRepositionBins({ active: -529, bins: 94, side: "y" });
  assert.deepEqual([plan.lower, plan.upper], [eng.min, eng.max]);
  assert.equal(pos.unitsForPct(50, 80, "y"), 87, "-50% below price on bin step 80: ln2/ln1.008 = 86.99");
  assert.ok(pos.widthPct(87, 80, "y") >= 50 && pos.widthPct(86, 80, "y") < 50);
  const pro = { kind: "pro", lower_tick: -53248, upper_tick: -51200, active_tick: -51000, tick_spacing: 256 };
  assert.equal(pos.oldWidth(pro), 8);
  const pp = pos.repositionPlan(pro, "x", 8);
  const pe = proRepositionTicks({ cur: -51000, spacing: 256, columns: 8, side: "x" });
  assert.deepEqual([pp.lower, pp.upper], [pe.lower, pe.upper]);
});

test("reposition on a USDC pool: the confirm text names the real quote token", async () => {
  const pos = await import("../bot/positions.js");
  assert.equal(pos.quoteSymbol({ pool_name: "RUSH-USDC" }), "USDC");
  assert.equal(pos.quoteSymbol({ pair: "GOAT-SOL" }), "SOL");
  assert.equal(pos.quoteSymbol({}), "SOL");
  const s = pos.repositionSummary({ pool_name: "RUSH-USDC", active_bin: -10, lower_bin: -100, upper_bin: -20 }, "spot");
  assert.equal(s.side, "y");
  assert.match(s.text, /isinya USDC/);
});

test("reposition amount: engine picks everything / exact / % and refuses more than the wallet holds", async () => {
  const { repositionAmount } = await import("../engine/dlmmPro.js");
  const SOL = 1_000_000_000n;
  assert.deepEqual(repositionAmount({ got: 5n * SOL, want: null, free: 9n * SOL }), { amount: 5n * SOL }, "default = what came out");
  assert.deepEqual(repositionAmount({ got: 5n * SOL, want: 2n * SOL, free: 9n * SOL }), { amount: 2n * SOL }, "less: rest stays in wallet");
  assert.deepEqual(repositionAmount({ got: 5n * SOL, want: 8n * SOL, free: 9n * SOL }), { amount: 8n * SOL }, "more: topped up from wallet");
  assert.ok(repositionAmount({ got: 5n * SOL, want: 10n * SOL, free: 9n * SOL }).error);
  assert.deepEqual(repositionAmount({ got: 1000n, want: null, free: 5000n, pct: 50 }), { amount: 500n });
  assert.ok(repositionAmount({ got: 1000n, want: null, free: 5000n, pct: 0 }).error);
});

test("reposition amount: UI checks the wallet before closing, buttons fit Telegram", async () => {
  const pos = await import("../bot/positions.js");
  const sol = { pool_name: "2027-SOL" }, usdc = { pool_name: "RUSH-USDC" };
  assert.equal(pos.repoSolSide(sol, "y"), true);
  assert.equal(pos.repoSolSide(sol, "x"), false, "token side: % only");
  assert.equal(pos.repoSolSide(usdc, "y"), false, "USDC side: % only");
  assert.equal(pos.repoAmountError({ sol: 8 }, { estSol: 5, walletSol: 3.2 }), null, "5 from position + 3.2 wallet - 0.1 reserve covers 8");
  assert.match(pos.repoAmountError({ sol: 8 }, { estSol: 5, walletSol: 2 }), /Saldo kurang. Maks ≈ 6\.9 SOL/);
  assert.equal(pos.repoAmountError(null, { estSol: 5, walletSol: NaN }), null, "Semua never needs the wallet read");
  assert.match(pos.repoAmountLabel(null, sol, "y", 9.8437), /Semua · ≈ 9\.8437 SOL/);
  assert.equal(pos.repoAmountLabel({ pct: 50 }, usdc, "y", 0), "50% USDC hasil posisi lama");
  const A = "9".repeat(44);
  for (const rows of [pos.repoAmountRows(A, { amount: null }, true), pos.repoAmountRows(A, { amount: { pct: 25 } }, false)]) {
    assert.ok(rows.flat().every((b) => b.callback_data.length <= 64));
    assert.ok(rows.every((r) => r.length <= 8));
  }
  assert.equal(pos.repoAmountRows(A, { amount: { pct: 25 } }, false)[0][1].text, "✅ 25%");
});

test("PnL card shows the pool kind pill: DLMM or DLMM PRO", async () => {
  const classic = await pos.cardData({ ...P, in_range: true }, { unit: "usd", candles: [] });
  assert.equal(classic.kindLabel, "DLMM");
  const pro = await pos.cardData({ ...P, in_range: true, kind: "pro" }, { unit: "usd", candles: [] });
  assert.equal(pro.kindLabel, "DLMM PRO");
});

test("exit result is one caption under the card: name, Nilai, PnL, short tx link, sell lines", () => {
  const p = { ...P, in_range: true, total_value_true_usd: 435.12, pnl_true_usd: -0.26, pnl_pct: -0.06 };
  const c = pos.exitCaption(p, { sell: true, txs: ["SIG0", "SIG1"], sold: ["Sold      <b>free → SOL</b>"], sellTx: "SIG2" });
  const lines = c.split("\n");
  assert.match(lines[0], /^✅ <b>Exit &amp; Sell selesai<\/b> · /);
  assert.equal(lines[1], "────────────");
  assert.match(c, /Nilai     <b>\$435\.12<\/b>/);
  assert.match(c, /PnL       <b>-\$0\.26 \(-0\.06%\)<\/b>/);
  // every tx on ONE line, one short link per step (exit = last exit tx)
  assert.equal(lines.at(-1), 'Tx: <a href="https://solscan.io/tx/SIG1">exit</a> · <a href="https://solscan.io/tx/SIG2">sell</a>');
  assert.equal(c.match(/<a /g).length, 2);
  assert.match(pos.exitCaption(p, {}), /^✅ <b>Posisi ditutup<\/b>/);
});

test("result messages carry a single Positions button, no separate 'Lihat posisi'", () => {
  for (const f of ["bot/positions.js", "bot/deploy.js", "bot/flip-menu.js"]) {
    const src = fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /Lihat posisi/, f);
  }
});

test("claim result is one line with one short tx link (last tx of a split claim)", () => {
  const src = fs.readFileSync(new URL("../bot/positions.js", import.meta.url), "utf8");
  assert.match(src, /const last = \(res\.txs \|\| \[\]\)\.filter\(Boolean\)\.at\(-1\);/);
  assert.match(src, /const lines = claimLines\(p, last, sold\);/);
});

test("claim success shows the claimed amount in both units and one short tx link", () => {
  const p = { ...P, unclaimed_fees_true_usd: 1.23, unclaimed_fees_sol: 0.0081 };
  const [head, amt, sold, tx] = pos.claimLines(p, "SIGLAST", { line: "Sold      <b>free → SOL</b>", tx: "SIGSELL" });
  assert.match(head, /^✅ <b>Claim success<\/b> · /);
  assert.match(amt, /^Claimed   <b>\$1\.23<\/b> \(0\.0081\d* SOL\)$/);
  assert.equal(sold, "Sold      <b>free → SOL</b>");
  assert.equal(tx, 'Tx: <a href="https://solscan.io/tx/SIGLAST">claim</a> · <a href="https://solscan.io/tx/SIGSELL">sell</a>');
  assert.equal(pos.claimLines(p, "SIGLAST")[3], 'Tx: <a href="https://solscan.io/tx/SIGLAST">claim</a>');
});

test("reposition result: success title, side, new position, ONE tx line (exit · deploy)", () => {
  const res = { side: "y", position: "NEWPOS", close_txs: ["C1", "C2", "C3"], deploy: { txs: ["D1", "D2"] } };
  const t = pos.repositionText({ ...P, pool_name: "free-SOL" }, res);
  const lines = t.split("\n");
  assert.equal(lines[0], "✅ <b>Reposition success</b> · free-SOL");
  assert.match(t, /Side      <b>SOL · below price<\/b>/);
  assert.match(t, /Position  <code>NEWPOS<\/code>/);
  assert.equal(lines.at(-1), 'Tx: <a href="https://solscan.io/tx/C3">exit</a> · <a href="https://solscan.io/tx/D2">deploy</a>');
  assert.equal(t.match(/<a /g).length, 2);
  assert.match(pos.repositionText(P, { side: "x", position: "N", close_txs: ["C"], deploy: { txs: ["D"] } }), /Token · above price/);
});

test("claim prompt is short: unclaimed in both units, one line per button", () => {
  const t = pos.claimPrompt({ ...P, unclaimed_fees_true_usd: 1.04, unclaimed_fees_sol: 0.007 });
  assert.match(t, /^💸 <b>Claim fees<\/b> · /);
  assert.match(t, /Unclaimed <b>\$1\.04<\/b> \(0\.007\d* SOL\)/);
  assert.match(t, /<b>Claim &amp; Sell<\/b> · claim, swap fee token → SOL/);
  assert.match(t, /<b>Only Claim<\/b> · claim ke wallet/);
  assert.doesNotMatch(t, /gak disentuh|gak di-swap|langsung/);
});

test("exit prompt is short and pro: value, PnL, one line on what happens", () => {
  const p = { ...P, total_value_true_usd: 474.32, pnl_true_usd: -0.12, pnl_pct: -0.02 };
  const t = pos.exitPrompt(p, true);
  const lines = t.split("\n");
  assert.equal(lines[0].replace(/ · .*/, ""), "🚪 <b>Exit &amp; Sell</b>");
  assert.match(t, /Value     <b>\$474\.32<\/b>/);
  assert.match(t, /PnL       <b>-\$0\.12 \(-0\.02%\)<\/b>/);
  assert.equal(lines.at(-1), "Withdraw 100% + claim + close, swap token → SOL");
  assert.doesNotMatch(t, /gak disentuh|lalu jual|Remove liquidity/);
  assert.equal(pos.exitPrompt(p, false).split("\n").at(-1), "Withdraw 100% + claim + close, token tetap di wallet");
});


test("live card caption is short and pro: title, value, PnL, fees, range", async () => {
  const { cardCaption } = await import("../bot/positions.js");
  const t = cardCaption({ pool_name: "$LEANBOY-SOL", value_usd: 657.2, pnl_usd: 20.07, pnl_pct: 3.15, unclaimed_fees_usd: 4.1, in_range: true });
  assert.match(t, /^📈 <b>.*LEANBOY-SOL<\/b> · DLMM\n────────────\n/);
  assert.match(t, /PnL {7}<b>\+?\$20\.07 \(\+3\.15%\)<\/b>/);
  assert.match(t, /Range {5}🟢 in range/);
  assert.doesNotMatch(t, /— PnL|PnL:/);
  assert.match(cardCaption({ pool_name: "X-SOL", pnl_usd: -1, pnl_pct: -1, in_range: false }), /^📉[\s\S]*🔴 out of range/);
});
