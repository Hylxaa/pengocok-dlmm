// PnL result card (1200x675), "PULSE LP" layout:
// left: brand, pair, big PnL, stats grid; right: exit badge + price chart with entry/exit.
// Background: user image from Settings (STORE_DIR/card-bg.*), else win.png/lose.png.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvas, GlobalFonts, loadImage } from "@napi-rs/canvas";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

let _fontReady = false;
function ensureFonts() {
  if (_fontReady) return;
  const p = path.join(ROOT, "fonts", "Oxanium-VariableFont.ttf");
  try { if (fs.existsSync(p)) GlobalFonts.registerFromPath(p, "Oxanium"); } catch {}
  for (const [f] of [["Regular", 400], ["Medium", 500], ["Semibold", 600], ["Bold", 700], ["Black", 900]]) {
    const fp = path.join(ROOT, "fonts", `Lato-${f}.ttf`);
    try { if (fs.existsSync(fp)) GlobalFonts.registerFromPath(fp, "PulseSans"); } catch {}
  }
  _fontReady = true;
}
const FONT = "PulseSans, Oxanium, 'DejaVu Sans', sans-serif";

const W = 1200, H = 675;
// Rendered at 2x (2400x1350): same layout and aspect, sharper text and lines (HD).
export const SCALE = 2;
const GREEN = "#4FE3B0";
const RED = "#FF7A7A";
const MUTED = "rgba(255,255,255,0.62)";
const LABEL = "rgba(255,255,255,0.78)";

// ─── Background setting (separate image for win and lose cards) ─
const bgDir = () => process.env.STORE_DIR || ROOT;
const BG_FILE = { win: "card-bg-win.img", lose: "card-bg-lose.img" };
const LEGACY_BG = "card-bg.img"; // single background from the first version = win

const kindOf = (kind) => (kind === "lose" ? "lose" : "win");

export function customBackgroundPath(kind = "win") {
  const p = path.join(bgDir(), BG_FILE[kindOf(kind)]);
  if (fs.existsSync(p)) return p;
  const legacy = path.join(bgDir(), LEGACY_BG);
  return kindOf(kind) === "win" && fs.existsSync(legacy) ? legacy : null;
}

/** Validate (must decode as an image) and store a custom background for `kind`. */
export async function saveCustomBackground(buffer, kind = "win") {
  const img = await loadImage(buffer); // throws on non-images
  if (img.width < 300 || img.height < 170) throw new Error("Gambar terlalu kecil (min 300x170)");
  const p = path.join(bgDir(), BG_FILE[kindOf(kind)]);
  fs.writeFileSync(`${p}.tmp`, buffer, { mode: 0o600 });
  fs.renameSync(`${p}.tmp`, p);
  return { width: img.width, height: img.height };
}

export function resetCustomBackground(kind = "win") {
  const files = [BG_FILE[kindOf(kind)], ...(kindOf(kind) === "win" ? [LEGACY_BG] : [])];
  for (const f of files) {
    const p = path.join(bgDir(), f);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
}

// ─── Drawing helpers ────────────────────────────────────────────
function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function drawCover(ctx, img) {
  const scale = Math.max(W / img.width, H / img.height);
  const dw = img.width * scale, dh = img.height * scale;
  ctx.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
}

function pill(ctx, text, x, y, { color = "#fff", border = "rgba(255,255,255,0.8)", fill = "rgba(0,0,0,0.25)", size = 18, alignRight = false } = {}) {
  ctx.font = `700 ${size}px ${FONT}`;
  const tw = ctx.measureText(text).width;
  const w = tw + size * 1.6, h = size * 1.9;
  const x0 = alignRight ? x - w : x;
  roundRect(ctx, x0, y, w, h, h / 2);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.strokeStyle = border;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.textBaseline = "middle";
  ctx.fillText(text, x0 + size * 0.8, y + h / 2 + 1);
  ctx.textBaseline = "alphabetic";
  return { x: x0, w, h };
}

/** 0.0000532 → "0.0(4)53" like the reference card; normal numbers keep 4 significant digits. */
export function fmtPrice(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return "—";
  if (n >= 0.001) return Number(n.toPrecision(4)).toString();
  const s = n.toExponential(1); // e.g. 5.3e-5
  const [m, e] = s.split("e-");
  const zeros = Number(e) - 1;
  return `0.0(${zeros})${m.replace(".", "")}`;
}

const money = (v) => `${Number(v) < 0 ? "-" : ""}$${Math.abs(Number(v) || 0).toFixed(2)}`;
const solMoney = (v) => `${Number(v) < 0 ? "-" : ""}${Math.abs(Number(v) || 0).toFixed(4)} SOL`;

/** Largest font size (<= size) at which `text` fits in maxW px. */
function fitFont(ctx, text, weight, size, maxW, min = 40) {
  let s = size;
  ctx.font = `${weight} ${s}px ${FONT}`;
  while (s > min && ctx.measureText(text).width > maxW) {
    s -= 2;
    ctx.font = `${weight} ${s}px ${FONT}`;
  }
  return s;
}

/** rgba() of a #RRGGBB colour. */
const alpha = (hex, a) => `rgba(${parseInt(hex.slice(1, 3), 16)},${parseInt(hex.slice(3, 5), 16)},${parseInt(hex.slice(5, 7), 16)},${a})`;

/**
 * iPhone-style glass widget: the card background, blurred, inside a rounded panel, with a dark
 * tint for contrast, a soft top highlight and a thin bright rim.
 */
function glassPanel(ctx, x, y, w, h, r, bg) {
  ctx.save();
  roundRect(ctx, x, y, w, h, r);
  ctx.clip();
  if (bg) {
    ctx.filter = `blur(${6 * SCALE}px)`;
    bg();
    ctx.filter = "none";
  }
  ctx.fillStyle = "rgba(16,18,26,0.16)";
  ctx.fillRect(x, y, w, h);
  const hl = ctx.createLinearGradient(0, y, 0, y + h);
  hl.addColorStop(0, "rgba(255,255,255,0.12)");
  hl.addColorStop(0.35, "rgba(255,255,255,0.03)");
  hl.addColorStop(1, "rgba(255,255,255,0.01)");
  ctx.fillStyle = hl;
  ctx.fillRect(x, y, w, h);
  ctx.restore();
  roundRect(ctx, x + 0.5, y + 0.5, w - 1, h - 1, r);
  ctx.strokeStyle = "rgba(255,255,255,0.26)";
  ctx.lineWidth = 1.2;
  ctx.stroke();
}

/** Smooth line through the points (midpoint quadratic curves); returns nothing, path stays open. */
function smoothPath(ctx, pts) {
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length - 1; i++) {
    const mx = (pts[i][0] + pts[i + 1][0]) / 2, my = (pts[i][1] + pts[i + 1][1]) / 2;
    ctx.quadraticCurveTo(pts[i][0], pts[i][1], mx, my);
  }
  const last = pts.at(-1);
  ctx.lineTo(last[0], last[1]);
}

function drawChart(ctx, x, y, w, h, { win, bg, candles, entryTime, exitTime, entryPrice, exitPrice, inRange, rangeLow, rangeHigh }) {
  glassPanel(ctx, x, y, w, h, 28, bg);

  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,0.7)";
  ctx.shadowBlur = 6 * SCALE;
  ctx.fillStyle = "#FFFFFF";
  ctx.font = `700 17px ${FONT}`;
  ctx.fillText("PRICE (SOL)", x + 24, y + 38);
  ctx.restore();
  if (inRange != null) {
    pill(ctx, inRange ? "IN RANGE" : "OUT OF RANGE", x + w - 22, y + 16, {
      color: inRange ? GREEN : RED, border: inRange ? GREEN : RED, fill: "rgba(0,0,0,0.25)", size: 15, alignRight: true,
    });
  }

  const cx = x + 24, cw = w - 48, cy = y + 88, ch = h - 88 - 54;
  const list = (candles || []).filter((c) => [c.o, c.h, c.l, c.c].every((v) => Number.isFinite(v) && v > 0));
  if (list.length < 2) {
    ctx.fillStyle = MUTED;
    ctx.font = `600 18px ${FONT}`;
    ctx.fillText("Chart tidak tersedia", cx + cw / 2 - 90, cy + ch / 2);
    return;
  }
  const hasRange = Number.isFinite(rangeLow) && Number.isFinite(rangeHigh) && rangeHigh > rangeLow;
  const vals = list.map((c) => c.c);
  if (hasRange) vals.push(rangeLow, rangeHigh);
  if (Number.isFinite(exitPrice) && exitPrice > 0) vals.push(exitPrice);
  // Log scale: DLMM bins are geometric, so every bin gets the same height.
  const lg = (v) => Math.log(v);
  const vHi = Math.max(...vals), vLo = Math.min(...vals);
  const pad = (lg(vHi) - lg(vLo)) * 0.1 || 0.01;
  const top = lg(vHi) + pad, bot = lg(vLo) - pad;
  const py = (p) => cy + ((top - lg(p)) / (top - bot)) * ch;
  const t0 = list[0].t, t1 = Math.max(list.at(-1).t, Number.isFinite(exitTime) ? exitTime : 0);
  const px = (t) => cx + (t1 === t0 ? 0 : ((t - t0) / (t1 - t0)) * cw);

  // position range: the real lower / upper bin prices as two dashed lines
  if (hasRange) {
    ctx.setLineDash([7, 6]);
    ctx.strokeStyle = "rgba(255,255,255,0.45)";
    ctx.lineWidth = 1.2;
    for (const v of [rangeHigh, rangeLow]) { ctx.beginPath(); ctx.moveTo(cx, py(v)); ctx.lineTo(cx + cw, py(v)); ctx.stroke(); }
    ctx.setLineDash([]);
  }

  // price line (closes), plain
  const lineColor = win === false ? RED : GREEN; // line follows the result: red on a loss, green on a profit
  const pts = list.map((c) => [px(c.t), py(c.c)]);
  if (Number.isFinite(exitTime) && Number.isFinite(exitPrice) && exitPrice > 0) pts.push([px(exitTime), py(exitPrice)]);
  // soft area under the line, then the line itself
  ctx.save();
  const area = ctx.createLinearGradient(0, cy, 0, cy + ch);
  area.addColorStop(0, alpha(lineColor, 0.26));
  area.addColorStop(1, alpha(lineColor, 0));
  ctx.beginPath();
  smoothPath(ctx, pts);
  ctx.lineTo(pts.at(-1)[0], cy + ch);
  ctx.lineTo(pts[0][0], cy + ch);
  ctx.closePath();
  ctx.fillStyle = area;
  ctx.fill();
  ctx.shadowColor = "rgba(0,0,0,0.55)";
  ctx.shadowBlur = 4 * SCALE;
  ctx.strokeStyle = lineColor;
  ctx.lineWidth = 2.5;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.beginPath();
  smoothPath(ctx, pts);
  ctx.stroke();
  ctx.restore();

  const marker = (t, price, color) => {
    if (!Number.isFinite(t)) return null;
    const xm = Math.min(cx + cw, Math.max(cx, px(t)));
    ctx.setLineDash([5, 5]);
    ctx.strokeStyle = "rgba(255,255,255,0.5)";
    ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(xm, cy - 8); ctx.lineTo(xm, cy + ch); ctx.stroke();
    ctx.setLineDash([]);
    if (Number.isFinite(price) && price > 0) {
      ctx.beginPath(); ctx.arc(xm, py(price), 6, 0, Math.PI * 2);
      ctx.fillStyle = color; ctx.fill();
      ctx.strokeStyle = "rgba(0,0,0,0.6)"; ctx.lineWidth = 2; ctx.stroke();
    }
    return xm;
  };
  const ex = marker(entryTime, entryPrice, "#FFFFFF");
  const xx = marker(exitTime, exitPrice, lineColor);
  ctx.font = `700 13px ${FONT}`;
  const tag = (xm, text) => {
    const tw = ctx.measureText(text).width + 18;
    const x0 = Math.min(cx + cw - tw, Math.max(cx, xm - tw / 2));
    roundRect(ctx, x0, cy - 36, tw, 24, 8);
    ctx.fillStyle = "rgba(10,12,20,0.9)"; ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.55)"; ctx.lineWidth = 1; ctx.stroke();
    ctx.fillStyle = "#fff";
    ctx.fillText(text, x0 + 9, cy - 19);
    return [x0, x0 + tw];
  };
  // Tags kept apart: EXIT goes right of ENTRY; at the right edge ENTRY steps left instead.
  const wEntry = ctx.measureText("ENTRY").width + 18;
  const wExit = ctx.measureText("EXIT").width + 18;
  if (ex != null && xx != null) {
    const exitX0 = Math.min(cx + cw - wExit, Math.max(xx - wExit / 2, ex + wEntry / 2 + 6));
    tag(Math.min(ex, exitX0 - 6 - wEntry / 2), "ENTRY");
    tag(exitX0 + wExit / 2, "EXIT");
  } else if (ex != null) tag(ex, "ENTRY");
  else if (xx != null) tag(xx, "EXIT");

  ctx.fillStyle = LABEL;
  ctx.font = `600 15px ${FONT}`;
  // thin shadow keeps HIGH / LOW readable over a light background behind the glass
  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,0.7)";
  ctx.shadowBlur = 6 * SCALE;
  // HIGH/LOW = position range edges when known (like the reference card), else price extremes.
  const hiV = hasRange ? rangeHigh : Math.max(...list.map((c) => c.c));
  const loV = hasRange ? rangeLow : Math.min(...list.map((c) => c.c));
  ctx.fillText(`HIGH ${fmtPrice(hiV)}`, cx, y + h - 20);
  const lowText = `LOW ${fmtPrice(loV)}`;
  ctx.fillText(lowText, cx + cw - ctx.measureText(lowText).width, y + h - 20);
  ctx.restore();
}

/**
 * renderPnlCard({ win, pair, pnlUsd, pnlPct, depositUsd, exitValueUsd, feesUsd, durationText,
 *   strategy, bins, exitLabel, candles, entryTime, exitTime, entryPrice, exitPrice, inRange, closedAt,
 *   unit, pnlSol, depositSol, exitValueSol, feesSol })
 * unit "sol" shows PnL / deposit / exit value / fees in SOL (the *Sol fields); default USD.
 * -> PNG Buffer. Throws when rendering fails (caller falls back to text).
 */
/** Stats that show money; hidden on a private card. */
const MONEY_STATS = new Set(["DEPOSIT", "EXIT VALUE", "FEES"]);

export async function renderPnlCard(o) {
  ensureFonts();
  const sol = o.unit === "sol";
  const pnlV = Number(sol ? o.pnlSol : o.pnlUsd) || 0;
  const amt = sol ? solMoney : money;
  const win = o.win ?? pnlV >= 0;
  const custom = customBackgroundPath(win ? "win" : "lose");
  let img;
  try {
    img = await loadImage(custom || path.join(ROOT, win ? "win.png" : "lose.png"));
  } catch {
    img = await loadImage(path.join(ROOT, win ? "win.png" : "lose.png"));
  }

  const canvas = createCanvas(W * SCALE, H * SCALE);
  const ctx = canvas.getContext("2d");
  ctx.scale(SCALE, SCALE);
  ctx.imageSmoothingQuality = "high";
  drawCover(ctx, img);
  // left-to-right dark gradient for readability, like the reference
  const g = ctx.createLinearGradient(0, 0, W, 0);
  g.addColorStop(0, "rgba(8,10,16,0.82)");
  g.addColorStop(0.45, "rgba(8,10,16,0.55)");
  g.addColorStop(1, "rgba(8,10,16,0.35)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);

  // brand: logo tile + PULSE LP + pool kind pill (measured on the reference card)
  roundRect(ctx, 50, 41, 52, 52, 12);
  ctx.fillStyle = "#FFFFFF"; ctx.fill();
  ctx.fillStyle = "#0B0D14"; ctx.font = `900 34px ${FONT}`;
  ctx.fillText("P", 64, 80);
  ctx.strokeStyle = GREEN; ctx.lineWidth = 3.5; ctx.lineCap = "round";
  ctx.beginPath(); ctx.arc(76, 67, 17, Math.PI * 0.15, Math.PI * 0.62); ctx.stroke();
  ctx.fillStyle = "#FFFFFF"; ctx.font = `700 26px ${FONT}`;
  ctx.fillText("PULSE LP", 124, 76);
  const brandW = ctx.measureText("PULSE LP").width;
  if ((o.kindLabel || o.subtitle)) pill(ctx, o.kindLabel || o.subtitle, 124 + brandW + 18, 50, { size: 14, fill: "rgba(0,0,0,0.25)" });

  // pair with accent bar
  const color = win ? GREEN : RED;
  roundRect(ctx, 51, 136, 4, 30, 2);
  ctx.fillStyle = color; ctx.fill();
  ctx.fillStyle = "#FFFFFF"; ctx.font = `600 40px ${FONT}`;
  ctx.fillText(String(o.pair || "?").slice(0, 18), 71, 164);

  // Private card: no money at all, the percentage becomes the big number.
  const priv = o.private === true;
  const pctText = `${Number(o.pnlPct) >= 0 ? "+" : ""}${(Number(o.pnlPct) || 0).toFixed(2)}%`;
  const big = priv ? pctText : sol ? `${pnlV >= 0 ? "+" : "-"}${Math.abs(pnlV).toFixed(4)} SOL` : `${pnlV >= 0 ? "+" : "-"}$${Math.abs(pnlV).toFixed(2)}`;
  // PnL: label, big number (a bit bigger than the reference), percent
  ctx.fillStyle = LABEL; ctx.font = `400 17px ${FONT}`;
  ctx.fillText(priv ? "PNL" : sol ? "PNL (SOL)" : "PNL (USD)", 53, 208);
  ctx.fillStyle = color;
  fitFont(ctx, big, 700, 62, 520);
  ctx.fillText(big, 56, 276);
  if (!priv) {
    ctx.font = `600 30px ${FONT}`;
    ctx.fillText(pctText, 53, 322);
  }

  const stats = [
    ["DEPOSIT", (sol ? o.depositSol : o.depositUsd) != null ? amt(sol ? o.depositSol : o.depositUsd) : "—"],
    ["EXIT VALUE", (sol ? o.exitValueSol : o.exitValueUsd) != null ? amt(sol ? o.exitValueSol : o.exitValueUsd) : "—"],
    ["FEES", (sol ? o.feesSol : o.feesUsd) != null ? amt(sol ? o.feesSol : o.feesUsd) : "—"],
    ["DURATION", o.durationText || "—"],
    ["STRATEGY", o.strategy || "—"],
    [o.binsLabel || "BINS", o.bins != null ? String(o.bins) : "—"],
  ].filter(([k]) => !priv || !MONEY_STATS.has(k));
  // stats: 2 columns x 3 rows, thin divider under each row
  stats.forEach(([k, v], i) => {
    const sx = i % 2 ? 309 : 68, row = Math.floor(i / 2), sy = 368 + row * 80;
    ctx.fillStyle = LABEL; ctx.font = `400 16px ${FONT}`;
    ctx.fillText(k, sx, sy);
    ctx.fillStyle = "#FFFFFF"; ctx.font = `600 26px ${FONT}`;
    ctx.fillText(String(v).slice(0, 14), sx, sy + 33);
  });
  ctx.strokeStyle = "rgba(255,255,255,0.32)"; ctx.lineWidth = 1.5;
  for (const yy of [424, 504].slice(0, Math.ceil(stats.length / 2) - 1)) { ctx.beginPath(); ctx.moveTo(52, yy); ctx.lineTo(548, yy); ctx.stroke(); }

  // right side
  pill(ctx, o.exitLabel || "MANUAL EXIT", W - 48, 36, { size: 17, alignRight: true, fill: "rgba(0,0,0,0.25)" });
  // glass widget, wider than tall, centred between the header and the footer
  drawChart(ctx, 612, 166, 540, 380, { ...o, win, bg: () => drawCover(ctx, img) });

  const ts = o.closedAt || `${new Date().toISOString().replace("T", " ").slice(0, 16)} UTC`;
  // footer: full-width divider, LP POSITION RESULT left, timestamp right
  ctx.strokeStyle = "rgba(255,255,255,0.22)"; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(52, 612); ctx.lineTo(W - 48, 612); ctx.stroke();
  ctx.fillStyle = LABEL; ctx.font = `400 16px ${FONT}`;
  ctx.fillText("LP POSITION RESULT", 52, 643);
  ctx.font = `400 16px ${FONT}`;
  ctx.fillText(ts, W - 48 - ctx.measureText(ts).width, 643);

  return canvas.toBuffer("image/png");
}

// ─── Price candles for the chart ────────────────────────────────

/** 1-minute candles in SOL from GeckoTerminal (works for DLMM and DLMM Pro pools). */
export async function fetchCandles(pool, fromSec, toSec = Math.floor(Date.now() / 1000)) {
  const span = Math.max(60, toSec - fromSec);
  // keep ~40-120 candles: pick the aggregation that fits the position age
  const [tf, agg] = span <= 2 * 3600 ? ["minute", 1] : span <= 10 * 3600 ? ["minute", 5]
    : span <= 30 * 3600 ? ["minute", 15] : span <= 5 * 86400 ? ["hour", 1] : ["hour", 4];
  const step = (tf === "minute" ? 60 : 3600) * agg;
  const before = Math.ceil(span / step * 0.6) + 5; // some context before entry
  const limit = Math.min(1000, Math.ceil(span / step) + before + 2);
  const url = `https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/ohlcv/${tf}?aggregate=${agg}&limit=${limit}&before_timestamp=${toSec + step}&currency=token`;
  const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(6000) });
  if (!res.ok) throw new Error(`GeckoTerminal ${res.status}`);
  const body = await res.json();
  const rows = body?.data?.attributes?.ohlcv_list || [];
  return rows
    .map(([t, o, h, l, c]) => ({ t, o: Number(o), h: Number(h), l: Number(l), c: Number(c) }))
    .filter((c) => c.t >= fromSec - before * step && c.t <= toSec + step)
    .sort((a, b) => a.t - b.t);
}

/** Price at time t (close of the last candle at or before t). */
export function priceAt(candles, t) {
  let p = null;
  for (const c of candles) { if (c.t <= t) p = c.c; else break; }
  return p ?? candles[0]?.o ?? null;
}

// "3j 12m" from an ISO opened_at; null when unknown
export function durationSince(openedAtIso) {
  if (!openedAtIso) return null;
  const ms = Date.now() - new Date(openedAtIso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return null;
  const m = Math.floor(ms / 60000);
  const h = Math.floor(m / 60);
  const d = Math.floor(h / 24);
  if (d > 0) return `${d}h ${h % 24}j`;
  if (h > 0) return `${h}j ${m % 60}m`;
  return `${m}m`;
}
