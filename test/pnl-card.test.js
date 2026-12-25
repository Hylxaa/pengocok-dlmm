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
