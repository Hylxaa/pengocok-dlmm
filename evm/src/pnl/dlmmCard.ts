// PnL card for EVM positions, same layout as the Solana DLMM bot card (1200x675):
// left: brand, pair, big PnL, stats grid; right: exit badge + real price chart with the
// position's tick range, entry and exit marked. Background = the DLMM bot's custom
// win/lose image when set, else the bundled win.png / lose.png.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, GlobalFonts, loadImage, type SKRSContext2D } from '@napi-rs/canvas';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = path.join(__dirname, '..', '..', 'assets', 'card');
const DLMM_STORE = process.env.DLMM_STORE_DIR || process.env.STORE_DIR || '.';

let fontReady = false;
function ensureFonts(): void {
  if (fontReady) return;
  const p = path.join(ASSETS, 'Oxanium-VariableFont.ttf');
  try {
    if (fs.existsSync(p)) GlobalFonts.registerFromPath(p, 'Oxanium');
  } catch {
    /* fall back to DejaVu */
  }
  for (const [f] of [["Regular", 400], ["Medium", 500], ["Semibold", 600], ["Bold", 700], ["Black", 900]]) {
    const fp = path.join(ASSETS, `Lato-${f}.ttf`);
    try { if (fs.existsSync(fp)) GlobalFonts.registerFromPath(fp, "PulseSans"); } catch {}
  }
  fontReady = true;
}
const FONT = "PulseSans, Oxanium, 'DejaVu Sans', sans-serif";

const W = 1200;
const H = 675;
// Rendered at 2x (2400x1350): same layout and aspect, sharper text and lines (HD).
export const SCALE = 2;
const GREEN = '#4FE3B0';
const RED = '#FF7A7A';
const MUTED = 'rgba(255,255,255,0.62)';
const LABEL = 'rgba(255,255,255,0.78)';

export type Candle = { t: number; o: number; h: number; l: number; c: number };

export type EvmCardInput = {
  pair: string;
  subtitle?: string | null;
  /** private card: money hidden, only the percentage */
  private?: boolean;
  /** protocol pill next to the brand (V4 / V3 / PCS V3) */
  kindLabel?: string | null;
  /** chain name shown in a pill at the top center (e.g. BASE) */
  chain?: string | null;
  quoteSymbol: string;
  pnlUsd: number;
  pnlPct: number | null;
  depositUsd: number | null;
  exitValueUsd: number | null;
  feesUsd: number | null;
  durationText: string | null;
  strategy: string | null;
  binsLabel: string;
  bins: string | null;
  exitLabel: string;
  candles: Candle[];
  entryTime: number | null;
  exitTime: number | null;
  entryPrice: number | null;
  exitPrice: number | null;
  inRange: boolean | null;
  rangeLow: number | null;
  rangeHigh: number | null;
  closedAt: string;
};

function backgroundPath(win: boolean): string {
  const custom = path.join(DLMM_STORE, win ? 'card-bg-win.img' : 'card-bg-lose.img');
  try {
    if (fs.existsSync(custom)) return custom;
  } catch {
    /* no access: bundled image */
  }
  return path.join(ASSETS, win ? 'win.png' : 'lose.png');
}

function roundRect(ctx: SKRSContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function pill(
  ctx: SKRSContext2D,
  text: string,
  x: number,
  y: number,
  o: { color?: string; border?: string; fill?: string; size?: number; alignRight?: boolean } = {},
): void {
  const { color = '#fff', border = 'rgba(255,255,255,0.8)', fill = 'rgba(0,0,0,0.25)', size = 18, alignRight = false } = o;
  ctx.font = `700 ${size}px ${FONT}`;
  const tw = ctx.measureText(text).width;
  const w = tw + size * 1.6;
  const h = size * 1.9;
  const x0 = alignRight ? x - w : x;
  roundRect(ctx, x0, y, w, h, h / 2);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.strokeStyle = border;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x0 + size * 0.8, y + h / 2 + 1);
  ctx.textBaseline = 'alphabetic';
}

/** 0.0000532 → "0.0(4)53" like the DLMM card; normal numbers keep 4 significant digits. */
export function fmtPrice(v: number | null | undefined): string {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return '—';
  if (n >= 0.001) return Number(n.toPrecision(4)).toString();
  const [m, e] = n.toExponential(1).split('e-');
  return `0.0(${Number(e) - 1})${m!.replace('.', '')}`;
}

const money = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(v || 0).toFixed(2)}`;

function fitFont(ctx: SKRSContext2D, text: string, weight: number, size: number, maxW: number, min = 40): void {
  let s = size;
  ctx.font = `${weight} ${s}px ${FONT}`;
  while (s > min && ctx.measureText(text).width > maxW) {
    s -= 2;
    ctx.font = `${weight} ${s}px ${FONT}`;
  }
}

/** rgba() of a #RRGGBB colour. */
const alpha = (hex: string, a: number) => `rgba(${parseInt(hex.slice(1, 3), 16)},${parseInt(hex.slice(3, 5), 16)},${parseInt(hex.slice(5, 7), 16)},${a})`;

/**
 * iPhone-style glass widget: the card background, blurred, inside a rounded panel, with a dark
 * tint for contrast, a soft top highlight and a thin bright rim.
 */
function glassPanel(ctx: SKRSContext2D, x: number, y: number, w: number, h: number, r: number, bg?: () => void): void {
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
function smoothPath(ctx: SKRSContext2D, pts: [number, number][]): void {
  ctx.moveTo(pts[0]![0], pts[0]![1]);
  for (let i = 1; i < pts.length - 1; i++) {
    const mx = (pts[i]![0] + pts[i + 1]![0]) / 2, my = (pts[i]![1] + pts[i + 1]![1]) / 2;
    ctx.quadraticCurveTo(pts[i]![0], pts[i]![1], mx, my);
  }
  const last = pts.at(-1)!;
  ctx.lineTo(last[0], last[1]);
}

function drawChart(ctx: SKRSContext2D, x: number, y: number, w: number, h: number, o: EvmCardInput, bg?: () => void): void {
  glassPanel(ctx, x, y, w, h, 28, bg);

  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,0.7)";
  ctx.shadowBlur = 6 * SCALE;
  ctx.fillStyle = '#FFFFFF';
  ctx.font = `700 17px ${FONT}`;
  ctx.fillText(`PRICE (${o.quoteSymbol.toUpperCase()})`, x + 24, y + 38);
  ctx.restore();
  if (o.inRange != null) {
    pill(ctx, o.inRange ? 'IN RANGE' : 'OUT OF RANGE', x + w - 22, y + 16, {
      color: o.inRange ? GREEN : RED,
      border: o.inRange ? GREEN : RED,
      fill: 'rgba(0,0,0,0.2)',
      size: 15,
      alignRight: true,
    });
  }

  const cx = x + 24;
  const cw = w - 48;
  const cy = y + 88;
  const ch = h - 88 - 54;
  const list = o.candles.filter((c) => [c.o, c.h, c.l, c.c].every((v) => Number.isFinite(v) && v > 0));
  if (list.length < 2) {
    ctx.fillStyle = MUTED;
    ctx.font = `600 18px ${FONT}`;
    ctx.fillText('Chart tidak tersedia', cx + cw / 2 - 90, cy + ch / 2);
    return;
  }
  const { rangeLow, rangeHigh, exitPrice, entryPrice, entryTime, exitTime, inRange } = o;
  const hasRange = rangeLow != null && rangeHigh != null && rangeHigh > rangeLow;
  const vals = list.map((c) => c.c);
  if (hasRange) vals.push(rangeLow!, rangeHigh!);
  if (exitPrice != null && exitPrice > 0) vals.push(exitPrice);
  // Log scale: ticks are geometric, so equal tick steps get equal height.
  const lg = Math.log;
  const vHi = Math.max(...vals);
  const vLo = Math.min(...vals);
  const pad = (lg(vHi) - lg(vLo)) * 0.1 || 0.01;
  const top = lg(vHi) + pad;
  const bot = lg(vLo) - pad;
  const py = (p: number) => cy + ((top - lg(p)) / (top - bot)) * ch;
  const t0 = list[0]!.t;
  const t1 = Math.max(list.at(-1)!.t, exitTime ?? 0);
  const px = (t: number) => cx + (t1 === t0 ? 0 : ((t - t0) / (t1 - t0)) * cw);
  // position range: the real lower / upper tick prices as two dashed lines
  if (hasRange) {
    ctx.setLineDash([7, 6]);
    ctx.strokeStyle = 'rgba(255,255,255,0.45)';
    ctx.lineWidth = 1.2;
    for (const v of [rangeHigh!, rangeLow!]) {
      ctx.beginPath();
      ctx.moveTo(cx, py(v));
      ctx.lineTo(cx + cw, py(v));
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  // price line (closes), plain
  const lineColor = o.pnlUsd < 0 ? RED : GREEN; // line follows the result: red on a loss, green on a profit
  const pts: [number, number][] = list.map((c) => [px(c.t), py(c.c)]);
  if (exitTime != null && exitPrice != null && exitPrice > 0) pts.push([px(exitTime), py(exitPrice)]);
  // soft area under the line, then the line itself
  ctx.save();
  const area = ctx.createLinearGradient(0, cy, 0, cy + ch);
  area.addColorStop(0, alpha(lineColor, 0.26));
  area.addColorStop(1, alpha(lineColor, 0));
  ctx.beginPath();
  smoothPath(ctx, pts);
  ctx.lineTo(pts.at(-1)![0], cy + ch);
  ctx.lineTo(pts[0]![0], cy + ch);
  ctx.closePath();
  ctx.fillStyle = area;
  ctx.fill();
  ctx.shadowColor = "rgba(0,0,0,0.55)";
  ctx.shadowBlur = 4 * SCALE;
  ctx.strokeStyle = lineColor;
  ctx.lineWidth = 2.5;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.beginPath();
  smoothPath(ctx, pts);
  ctx.stroke();
  ctx.restore();

  const marker = (t: number | null, price: number | null, color: string): number | null => {
    if (t == null || !Number.isFinite(t)) return null;
    const xm = Math.min(cx + cw, Math.max(cx, px(t)));
    ctx.setLineDash([5, 5]);
    ctx.strokeStyle = 'rgba(255,255,255,0.5)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(xm, cy - 8);
    ctx.lineTo(xm, cy + ch);
    ctx.stroke();
    ctx.setLineDash([]);
    if (price != null && price > 0) {
      ctx.beginPath();
      ctx.arc(xm, py(price), 6, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = 'rgba(0,0,0,0.6)';
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    return xm;
  };
  const ex = marker(entryTime, entryPrice, '#FFFFFF');
  const xx = marker(exitTime, exitPrice, lineColor);
  ctx.font = `700 13px ${FONT}`;
  const tag = (xm: number, text: string): [number, number] => {
    const tw = ctx.measureText(text).width + 18;
    const x0 = Math.min(cx + cw - tw, Math.max(cx, xm - tw / 2));
    roundRect(ctx, x0, cy - 36, tw, 24, 8);
    ctx.fillStyle = 'rgba(10,12,20,0.9)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.55)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.fillText(text, x0 + 9, cy - 19);
    return [x0, x0 + tw];
  };
  // Tags kept apart: EXIT goes right of ENTRY; at the right edge ENTRY steps left instead.
  const wEntry = ctx.measureText('ENTRY').width + 18;
  const wExit = ctx.measureText('EXIT').width + 18;
  if (ex != null && xx != null) {
    const exitX0 = Math.min(cx + cw - wExit, Math.max(xx - wExit / 2, ex + wEntry / 2 + 6));
    tag(Math.min(ex, exitX0 - 6 - wEntry / 2), 'ENTRY');
    tag(exitX0 + wExit / 2, 'EXIT');
  } else if (ex != null) tag(ex, 'ENTRY');
  else if (xx != null) tag(xx, 'EXIT');

  ctx.fillStyle = LABEL;
  ctx.font = `600 15px ${FONT}`;
  // thin shadow keeps HIGH / LOW readable over a light background behind the glass
  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,0.7)";
  ctx.shadowBlur = 6 * SCALE;
  const hiV = hasRange ? rangeHigh! : Math.max(...list.map((c) => c.c));
  const loV = hasRange ? rangeLow! : Math.min(...list.map((c) => c.c));
  ctx.fillText(`HIGH ${fmtPrice(hiV)}`, cx, y + h - 20);
  const lowText = `LOW ${fmtPrice(loV)}`;
  ctx.fillText(lowText, cx + cw - ctx.measureText(lowText).width, y + h - 20);
  ctx.restore();
}

export async function renderEvmPnlCard(o: EvmCardInput): Promise<Buffer> {
  ensureFonts();
  const win = o.pnlUsd >= 0;
  let img;
  try {
    img = await loadImage(backgroundPath(win));
  } catch {
    img = await loadImage(path.join(ASSETS, win ? 'win.png' : 'lose.png'));
  }

  const canvas = createCanvas(W * SCALE, H * SCALE);
  const ctx = canvas.getContext('2d');
  ctx.scale(SCALE, SCALE);
  ctx.imageSmoothingQuality = 'high';
  const scale = Math.max(W / img.width, H / img.height);
  const cover = () => ctx.drawImage(img, (W - img.width * scale) / 2, (H - img.height * scale) / 2, img.width * scale, img.height * scale);
  cover();
  const g = ctx.createLinearGradient(0, 0, W, 0);
  g.addColorStop(0, 'rgba(8,10,16,0.82)');
  g.addColorStop(0.45, 'rgba(8,10,16,0.55)');
  g.addColorStop(1, 'rgba(8,10,16,0.35)');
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
  if (o.kindLabel) pill(ctx, o.kindLabel, 124 + brandW + 18, 50, { size: 14, fill: "rgba(0,0,0,0.25)" });

  // pair with accent bar
  const color = win ? GREEN : RED;
  roundRect(ctx, 51, 136, 4, 30, 2);
  ctx.fillStyle = color; ctx.fill();
  ctx.fillStyle = "#FFFFFF"; ctx.font = `600 40px ${FONT}`;
  ctx.fillText(o.pair.slice(0, 18), 71, 164);

  // Private card: no money at all, the percentage becomes the big number.
  const priv = o.private === true;
  const pctText = `${(o.pnlPct ?? 0) >= 0 ? "+" : ""}${(o.pnlPct ?? 0).toFixed(2)}%`;
  const big = priv ? pctText : `${win ? "+" : "-"}$${Math.abs(o.pnlUsd).toFixed(2)}`;
  // PnL: label, big number (a bit bigger than the reference), percent
  ctx.fillStyle = LABEL; ctx.font = `400 17px ${FONT}`;
  ctx.fillText(priv ? "PNL" : "PNL (USD)", 53, 208);
  ctx.fillStyle = color;
  fitFont(ctx, big, 700, 62, 520);
  ctx.fillText(big, 56, 276);
  if (!priv) {
    ctx.font = `600 30px ${FONT}`;
    ctx.fillText(pctText, 53, 322);
  }

  const stats: [string, string][] = [
    ["DEPOSIT", o.depositUsd != null ? money(o.depositUsd) : "—"],
    ["EXIT VALUE", o.exitValueUsd != null ? money(o.exitValueUsd) : "—"],
    ["FEES", o.feesUsd != null ? money(o.feesUsd) : "—"],
    ["DURATION", o.durationText || "—"],
    ["STRATEGY", o.strategy || "—"],
    [o.binsLabel, o.bins ?? "—"],
  ].filter(([k]) => !priv || !["DEPOSIT", "EXIT VALUE", "FEES"].includes(k)) as [string, string][];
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

  // right side: exit pill, chain pill centered at the top (ROBINHOOD / BASE / BSC / ETHEREUM)
  pill(ctx, o.exitLabel, W - 48, 36, { size: 17, alignRight: true, fill: 'rgba(0,0,0,0.25)' });
  if (o.chain) {
    ctx.font = `700 17px ${FONT}`;
    const cw = ctx.measureText(o.chain).width + 17 * 1.6;
    pill(ctx, o.chain, (W - cw) / 2 + 60, 36, { size: 17, fill: 'rgba(0,0,0,0.25)' });
  }
  // glass widget, wider than tall, centred between the header and the footer
  drawChart(ctx, 612, 166, 540, 380, o, cover);

  // footer: full-width divider, LP POSITION RESULT left, timestamp right
  ctx.strokeStyle = "rgba(255,255,255,0.22)"; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(52, 612); ctx.lineTo(W - 48, 612); ctx.stroke();
  ctx.fillStyle = LABEL; ctx.font = `400 16px ${FONT}`;
  ctx.fillText("LP POSITION RESULT", 52, 643);
  ctx.font = `400 16px ${FONT}`;
  ctx.fillText(o.closedAt, W - 48 - ctx.measureText(o.closedAt).width, 643);

  return canvas.toBuffer('image/png');
}

// ─── data ───────────────────────────────────────────────────────

const GECKO_NET: Record<number, string> = { 4663: 'robinhood', 8453: 'base', 56: 'bsc', 1: 'eth' };

/**
 * Candles priced as quote per 1 base token (GeckoTerminal, works for v3 pool addresses and
 * v4 pool ids). Aggregation picked so the position's life spans ~40-120 candles.
 */
export async function fetchEvmCandles(
  chainId: number,
  pool: string,
  baseToken: string,
  fromSec: number,
  toSec: number,
): Promise<Candle[]> {
  const net = GECKO_NET[chainId];
  if (!net) return [];
  const span = Math.max(60, toSec - fromSec);
  const [tf, agg] =
    span <= 2 * 3600 ? ['minute', 1]
    : span <= 10 * 3600 ? ['minute', 5]
    : span <= 30 * 3600 ? ['minute', 15]
    : span <= 5 * 86400 ? ['hour', 1]
    : ['hour', 4];
  const step = (tf === 'minute' ? 60 : 3600) * (agg as number);
  const before = Math.ceil((span / step) * 0.6) + 5;
  const limit = Math.min(1000, Math.max(60, Math.ceil(span / step) + before + 2));
  const url =
    `https://api.geckoterminal.com/api/v2/networks/${net}/pools/${pool}/ohlcv/${tf}` +
    `?aggregate=${agg}&limit=${limit}&before_timestamp=${toSec + step}&currency=token&token=${baseToken}`;
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(6000) });
  if (!res.ok) throw new Error(`GeckoTerminal ${res.status}`);
  const body = (await res.json()) as { data?: { attributes?: { ohlcv_list?: number[][] } } };
  const rows = body?.data?.attributes?.ohlcv_list ?? [];
  const all = rows
    .map(([t, o, h, l, c]) => ({ t: t!, o: Number(o), h: Number(h), l: Number(l), c: Number(c) }))
    .filter((c) => c.t <= toSec + step)
    .sort((a, b) => a.t - b.t);
  const inWindow = all.filter((c) => c.t >= fromSec - before * step);
  if (inWindow.length >= 2 || all.length < 2) return inWindow;
  // GeckoTerminal only returns candles that had trades: a short position in a quiet pool
  // gets none, so show the last real candles before it instead of an empty chart.
  return all.slice(-Math.max(12, before));
}

/** Close of the last candle at or before t. */
export function priceAt(candles: Candle[], t: number): number | null {
  let p: number | null = null;
  for (const c of candles) {
    if (c.t <= t) p = c.c;
    else break;
  }
  return p ?? candles[0]?.o ?? null;
}

/** "3h 12j" / "2j 5m" / "7m" like the DLMM card. */
export function durationText(fromMs: number, toMs: number): string | null {
  const ms = toMs - fromMs;
  if (!Number.isFinite(ms) || ms < 0) return null;
  const m = Math.floor(ms / 60000);
  const h = Math.floor(m / 60);
  const d = Math.floor(h / 24);
  if (d > 0) return `${d}h ${h % 24}j`;
  if (h > 0) return `${h}j ${m % 60}m`;
  return `${m}m`;
}

/** "2026-12-31 20:35 WIB" */
export function wibStamp(ms: number): string {
  return `${new Date(ms + 7 * 3600_000).toISOString().replace('T', ' ').slice(0, 16)} WIB`;
}
