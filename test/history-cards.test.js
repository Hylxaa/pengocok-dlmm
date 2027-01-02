import test from "node:test";
import assert from "node:assert/strict";
import { historyButtons, historyText, historyCaption, historyCardData } from "../bot/history.js";

const E = (i, pnl, pct) => ({ position: `Pos${i}xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`.slice(0, 44), pool: "Pool1", pool_name: `T${i}-SOL`, strategy: "bid_ask", amount_sol: 1, pnl_usd: pnl, pnl_pct: pct, fees_usd: 0.5, opened_at: "2027-01-02T03:00:00.000Z", closed_at: "2027-01-02T03:20:00.000Z" });

test("history: one card button per shown entry, 5 per row, then Private · Refresh · Menu", () => {
  const recent = Array.from({ length: 7 }, (_, i) => E(i, 1, 1));
  const rows = historyButtons(recent);
  assert.deepEqual(rows.map((r) => r.length), [5, 2, 3]);
  assert.equal(rows[0][0].text, "🖼️ 1");
  assert.equal(rows[0][0].callback_data, `hist:c:${recent[0].position}`);
  assert.ok(rows.flat().every((b) => b.callback_data.length <= 64));
  assert.deepEqual(rows.at(-1).map((b) => b.text), ["Private", "🔄 Refresh", "⬅️ Menu"]);
  assert.equal(historyButtons(recent, true).at(-1)[0].text, "Show");
});

test("history private: no $ anywhere, percentages stay", () => {
  const all = [E(1, 12.34, 4.56), E(2, -3.2, -1.5)];
  const open = historyText(all, false);
  assert.match(open, /Total PnL: \$9\.14/);
  const priv = historyText(all, true);
  assert.equal(priv.includes("$"), false);
  assert.match(priv, /PnL: \+4\.56%/);
  assert.match(priv, /PnL: -1\.5%/);
  assert.equal(historyCaption(all[0], true).includes("$"), false);
  assert.match(historyCaption(all[0], false), /PnL       <b>\$12\.34 \(\+4\.56%\)<\/b>/);
});

test("history card data: deposit from pnl and %, exit = deposit + pnl, real times", async () => {
  const d = await historyCardData(E(1, 12.5, 5), { candles: [], kind: "pro", priv: true });
  assert.equal(d.depositUsd, 250);
  assert.equal(d.exitValueUsd, 262.5);
  assert.equal(d.kindLabel, "DLMM PRO");
  assert.equal(d.durationText, "20m");
  assert.equal(d.exitLabel, "CLOSED");
  assert.equal(d.private, true);
  assert.equal(d.binsLabel, "RESULT");
  assert.equal(d.bins, "WIN");
  const n = await historyCardData(E(1, 12.5, 5), { candles: [], kind: "dlmm", priv: false });
  assert.equal(n.binsLabel, "SIZE");
  assert.equal(n.bins, "1 SOL");
  assert.equal(n.kindLabel, "DLMM");
});
