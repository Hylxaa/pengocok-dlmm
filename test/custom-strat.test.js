import test from "node:test";
import assert from "node:assert/strict";

// bos's "sea" (Meteora web, SOL side drawn, token side full): screen order left to right.
const SEA_SOL_SCREEN = [8, 8, 8, 8, 8, 7, 6, 5, 4, 3, 3, 3, 4, 5, 6, 7];
const FULL = Array(16).fill(8);

test("shape key round-trips per side, empty or malformed shapes are rejected", async () => {
  const { shapeKey, parseShape, shapeText, storeIndex, PRESETS, CELLS } = await import("../engine/mix.js");
  const sol = Array(CELLS); SEA_SOL_SCREEN.forEach((v, c) => { sol[storeIndex("sol", c)] = v; });
  assert.deepEqual(sol.slice(0, 4), [7, 6, 5, 4], "stored near price first: the right end of the SOL drawing");
  const k = shapeKey({ sol, token: FULL });
  assert.equal(k.length, 33);
  assert.deepEqual(parseShape(k), { sol, token: FULL });
  assert.equal(shapeText(parseShape(k)), "█████▇▆▅▄▃▃▃▄▅▆▇┊████████████████", "preview matches the web grid left to right");
  assert.equal(shapeKey({ sol: Array(16).fill(0), token: FULL }), null, "empty SOL side");
  assert.equal(parseShape("k123"), null);
  assert.equal(parseShape("bid_ask"), null);
  assert.ok(PRESETS.bid_ask[0] < PRESETS.bid_ask[15] && PRESETS.curve[0] > PRESETS.curve[15]);
});

test("tap a box: filled box goes (with the ones above), empty box fills the column up to it", async () => {
  const { toggleBox } = await import("../engine/mix.js");
  assert.equal(toggleBox(8, 8), 7, "tap the top box -> it disappears");
  assert.equal(toggleBox(8, 3), 2, "tap box 3 of a full column -> 3..8 disappear");
  assert.equal(toggleBox(2, 5), 5, "tap an empty box -> column fills up to it");
  assert.equal(toggleBox(1, 1), 0, "last box can go too");
});

test("editor: 8x8 box grid of ONE side, SOL edits never touch the token side", async () => {
  const { csEditView } = await import("../bot/settings.js");
  const d = { name: "sea", shape: { sol: [...FULL], token: [...FULL] }, side: "sol", page: 0 };
  const v = csEditView(d);
  const grid = v.rows.slice(0, 8);
  assert.ok(grid.every((r) => r.length === 8), "8 columns per row (Telegram max)");
  // SOL page 0 = kolom 1-8 = the 8 screen columns right next to the price (right half of the SOL side).
  assert.equal(grid[0][0].callback_data, "set:csb:8:8");
  assert.equal(grid[0][7].callback_data, "set:csb:8:15", "rightmost box touches the price");
  assert.equal(grid[0][0].text, "🟦");
  const paging = v.rows[8];
  assert.deepEqual(paging.map((b) => b.text), ["◀ Kolom 9-16", "✅ Kolom 1-8"], "SOL grows to the left: 9-16 sits on the left");
  const far = csEditView({ ...d, page: 1 });
  assert.equal(far.rows[0][0].callback_data, "set:csb:8:0", "kolom 9-16 = far left of the SOL side");
  const tok = csEditView({ ...d, side: "token", page: 0 });
  assert.deepEqual(tok.rows[8].map((b) => b.text), ["✅ Kolom 1-8", "Kolom 9-16 ▶"], "token grows to the right");
  assert.equal(tok.rows[0][0].callback_data, "set:csb:8:0", "token kolom 1 touches the price on the left");
  assert.ok(v.rows.flat().length <= 100, "Telegram max 100 buttons");
  assert.ok(v.rows.flat().every((b) => b.callback_data.length <= 64));
  // Tap screen column 10 (SOL page 2), box 3: SOL column drops to 2, token untouched.
  const { storeIndex } = await import("../engine/mix.js");
  const before = [...d.shape.token];
  const i = storeIndex("sol", 9);
  d.shape.sol[i] = (await import("../engine/mix.js")).toggleBox(d.shape.sol[i], 3);
  assert.equal(d.shape.sol[i], 2);
  assert.deepEqual(d.shape.token, before, "token side unchanged");
  const t = csEditView({ ...d, side: "token", page: 1 });
  assert.equal(t.rows[0][0].text, "🟪");
  assert.match(t.text, /Token/);
});

test("typed heights: 16 numbers 0-8 in screen order", async () => {
  const { parseHeights } = await import("../bot/custom-strat.js");
  assert.deepEqual(parseHeights("8 8 8 8 8 7 6 5 4 3 3 3 4 5 6 7"), SEA_SOL_SCREEN);
  assert.deepEqual(parseHeights("8888876543334567"), SEA_SOL_SCREEN);
  assert.equal(parseHeights("1 2 3"), null);
  assert.equal(parseHeights("0000000000000000"), null);
});

test("saved customs show up as Pro strategy choices only, resolved by stable id", async () => {
  const cs = await import("../bot/custom-strat.js");
  const { strategyLabel } = await import("../bot/format.js");
  const r = cs.addCustom("sea", { sol: [...FULL], token: [...FULL] });
  assert.equal(r.ok, true);
  const pro = cs.strategyChoices("pro"), classic = cs.strategyChoices("dlmm");
  assert.equal(pro.at(-1).label, "sea");
  assert.ok(!classic.some((c) => c.key === r.custom.key || c.key === "wave"));
  assert.equal(cs.resolveStrategy(r.custom.id), r.custom.key);
  assert.equal(strategyLabel(r.custom.key), "sea");
  assert.ok(pro.every((c) => `pos:rps:${"9".repeat(44)}:${c.code}`.length <= 64));
  cs.removeCustom(r.custom.id);
  assert.match(strategyLabel(r.custom.key), /^Custom /);
  assert.equal(cs.addCustom("X", { sol: Array(16).fill(0), token: FULL }).ok, false);
});

test("each side uses its own drawing on the pool's real columns (real SDK)", async () => {
  const s = await import("@meteora-ag/dlmm-pro-sdk");
  const BN = (await import("bn.js")).default;
  const { shapeKey, storeIndex } = await import("../engine/mix.js");
  const P = await import("../engine/dlmmPro.js");
  await P.proSdk();
  const sqrtAt = (t) => s.getSqrtPriceFromTickId(t);
  const sol = Array(16); SEA_SOL_SCREEN.forEach((v, c) => { sol[storeIndex("sol", c)] = v; });
  const key = shapeKey({ sol, token: [8, 8, 8, 8, 0, 0, 0, 0, 0, 0, 0, 0, 4, 4, 4, 4] });
  for (const [sp, side, cols] of [[256, "y", 16], [64, "y", 32], [128, "x", 16], [16, "x", 48]]) {
    const cur = -60000 + 37, f = Math.floor(cur / sp) * sp;
    const [lower, upper] = side === "y" ? [f - cols * sp, f] : [f + sp, f + (cols + 1) * sp];
    const pool = { tickCurrentId: cur, tickSpacing: sp, sqrtPrice: sqrtAt(cur) };
    const L = P.meteoraProLayers({ strategy: key, pool, lower, upper, sqrtAt, side });
    // Summed weight per column, left to right on screen.
    const per = [];
    for (let t = lower; t < upper; t += sp) per.push(L.filter((l) => l.tickLowerId <= t && l.tickUpperId >= t + sp).reduce((a, l) => a + l.weight, 0));
    const top = Math.max(...per);
    const drawn = per.map((w) => Math.round((w / top) * 8));
    const step = cols / 16;
    const pick = (arr) => arr.filter((_, i) => i % step === 0);
    if (side === "y") assert.deepEqual(pick(drawn), SEA_SOL_SCREEN, `sp${sp} SOL side = the drawing`);
    else assert.deepEqual(pick(drawn), [8, 8, 8, 8, 0, 0, 0, 0, 0, 0, 0, 0, 4, 4, 4, 4], `sp${sp} token side = its own drawing`);
    assert.ok(L.length <= 20 && L.every((l) => (side === "y" ? l.tickUpperId <= f : l.tickLowerId > cur)));
    const m = s.multiplierFromAmounts({ ranges: L, tickSpacing: sp, currentTickId: cur, currentSqrtPrice: pool.sqrtPrice,
      amountX: new BN(side === "x" ? "1000000000000" : "0"), amountY: new BN(side === "y" ? "1000000000" : "0"),
      mintX: { decimals: 6, tlvData: Buffer.alloc(0) }, mintY: { decimals: 9, tlvData: Buffer.alloc(0) }, epoch: 0n });
    assert.ok(!m.isZero());
  }
  assert.equal(P.isProStrategy(key), true);
});
