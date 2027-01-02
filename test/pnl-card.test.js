import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCanvas } from "@napi-rs/canvas";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cardbg-"));
process.env.STORE_DIR = dir;
const card = await import("../bot/pnl-card.js");

const png = (w, h) => createCanvas(w, h).toBuffer("image/png");
const base = { pair: "X-SOL", pnlPct: 1, candles: [], durationText: "1m" };

test("win and lose backgrounds are stored separately", async () => {
  assert.equal(card.customBackgroundPath("win"), null);
  assert.equal(card.customBackgroundPath("lose"), null);
  await card.saveCustomBackground(png(1200, 675), "lose");
  assert.equal(card.customBackgroundPath("win"), null);
  assert.ok(card.customBackgroundPath("lose").endsWith("card-bg-lose.img"));
  await card.saveCustomBackground(png(800, 450), "win");
  assert.ok(card.customBackgroundPath("win").endsWith("card-bg-win.img"));
  card.resetCustomBackground("win");
  assert.equal(card.customBackgroundPath("win"), null);
  assert.ok(card.customBackgroundPath("lose"));
});

test("old single background counts as the win background", () => {
  fs.writeFileSync(path.join(dir, "card-bg.img"), png(1200, 675));
  assert.ok(card.customBackgroundPath("win").endsWith("card-bg.img"));
  card.resetCustomBackground("win");
  assert.equal(card.customBackgroundPath("win"), null);
});

test("rejects non-images and tiny images", async () => {
  await assert.rejects(card.saveCustomBackground(Buffer.from("not an image"), "win"));
  await assert.rejects(card.saveCustomBackground(png(100, 50), "win"), /terlalu kecil/);
});

test("renders win and lose cards with custom backgrounds", async () => {
  await card.saveCustomBackground(png(1200, 675), "win");
  const w = await card.renderPnlCard({ ...base, win: true, pnlUsd: 5 });
  const l = await card.renderPnlCard({ ...base, win: false, pnlUsd: -5 });
  for (const b of [w, l]) assert.equal(b.subarray(1, 4).toString(), "PNG");
});

test("fmtPrice compresses tiny prices like the reference card", () => {
  assert.equal(card.fmtPrice(0.000053), "0.0(4)53");
  assert.equal(card.fmtPrice(0.000021), "0.0(4)21");
  assert.equal(card.fmtPrice(61.49), "61.49");
});

test("card renders in SOL mode (long SOL amounts fit) and in USD mode", async () => {
  const sol = await card.renderPnlCard({ ...base, unit: "sol", pnlSol: -12.3456, depositSol: 100.1234, exitValueSol: 87.7778, feesSol: 0.1541, pnlUsd: 99 });
  const usd = await card.renderPnlCard({ ...base, unit: "usd", pnlUsd: -2.94, depositUsd: 604.45, exitValueUsd: 601.51, feesUsd: 9.46 });
  for (const b of [sol, usd]) assert.equal(b.subarray(1, 4).toString(), "PNG");
});

test("private card renders without money stats", async () => {
  const { renderPnlCard } = await import("../bot/pnl-card.js");
  const candles = Array.from({ length: 20 }, (_, i) => ({ t: 1_800_000_000 + i * 60, o: 1, h: 1.1, l: 0.9, c: 1 + i / 100 }));
  const png = await renderPnlCard({ private: true, win: true, pair: "X-SOL", pnlUsd: 18.42, pnlPct: 3.15, depositUsd: 584.2, exitValueUsd: 602.62, feesUsd: 6.11, durationText: "1j", strategy: "SPOT", bins: 69, candles, entryTime: candles[2].t, exitTime: candles.at(-1).t, entryPrice: 1, exitPrice: 1.19 });
  assert.ok(png.length > 10_000);
});
