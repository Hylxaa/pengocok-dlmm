import test from "node:test";
import assert from "node:assert/strict";

// Real case: 2027-SOL reposition 4g9PEvDS put 9.8437 SOL in over two txs (9.1823 + 0.6614).
// Meteora indexed only the first for a while, and the card showed +$41 (+7.5%) on a 5-minute-old
// position. The bot's own deposit amount must win whenever the API total is short of it.
test("PnL ignores a partially indexed deposit (reposition split over two txs)", async () => {
  const { addPosition } = await import("../store.js");
  const { buildPosition } = await import("../engine/pnl.js");
  const position = "4g9PEvDSsTZu8WFdikc4NnF2cGce7wybSUn5zK1Y8mgU";
  addPosition({ position, pool: "P", pool_name: "2027-SOL", kind: "dlmm", strategy: "bid_ask", amount_sol: 9.843713936, min_bin: -516, max_bin: -423, opened_at: new Date().toISOString() });
  const solUsd = 59.73;
  const f = { position, baseMint: null, xRaw: "0", decX: 6, yRaw: String(9_843_000_000), decY: 9, feeXRaw: "0", feeYRaw: "0", active: -430, lower: -516, upper: -423 };
  const api = (sol) => ({ allTimeDeposits: { total: { sol: String(sol), usd: String(sol * solUsd) } }, allTimeWithdrawals: { total: { sol: "0", usd: "0" } }, allTimeFees: { total: { sol: "0", usd: "0" } } });

  const partial = buildPosition(f, {}, solUsd, api(9.1823), true);
  assert.ok(Math.abs(partial.pnl_sol ?? partial.pnlSol ?? 0) < 0.01, `partial index must not look like profit: ${JSON.stringify({ sol: partial.pnl_sol, pct: partial.pnl_pct })}`);
  assert.ok(Math.abs(partial.pnl_pct) < 0.5, `pct ${partial.pnl_pct}`);

  const full = buildPosition(f, {}, solUsd, api(9.843713135), true);
  assert.ok(Math.abs(full.pnl_pct) < 0.5, `full index pct ${full.pnl_pct}`);

  // A real later top-up (API above the bot's amount) still counts.
  const topped = buildPosition({ ...f, yRaw: String(12_000_000_000) }, {}, solUsd, api(12), true);
  assert.ok(Math.abs(topped.pnl_pct) < 0.5, `top-up pct ${topped.pnl_pct}`);
});
