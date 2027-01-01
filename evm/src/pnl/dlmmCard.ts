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
  fontReady = true;
}
const FONT = "Oxanium, 'DejaVu Sans', sans-serif";

const W = 1200;
const H = 675;
const GREEN = '#4FE3B0';
const RED = '#FF7A7A';
const MUTED = 'rgba(255,255,255,0.62)';
const LABEL = 'rgba(255,255,255,0.78)';

export type Candle = { t: number; o: number; h: number; l: number; c: number };

export type EvmCardInput = {
  pair: string;
  subtitle?: string | null;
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

function drawChart(ctx: SKRSContext2D, x: number, y: number, w: number, h: number, o: EvmCardInput): void {
  roundRect(ctx, x, y, w, h, 22);
  ctx.fillStyle = 'rgba(12,16,26,0.62)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.10)';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = LABEL;
  ctx.font = `700 18px ${FONT}`;
  ctx.fillText(`PRICE (${o.quoteSymbol.toUpperCase()})`, x + 24, y + 38);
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
  const cy = y + 74;
  const ch = h - 74 - 64;
  const list = o.candles.filter((c) => [c.o, c.h, c.l, c.c].every((v) => Number.isFinite(v) && v > 0));
  if (list.length < 2) {
    ctx.fillStyle = MUTED;
    ctx.font = `600 18px ${FONT}`;
    ctx.fillText('Chart tidak tersedia', cx + cw / 2 - 90, cy + ch / 2);
    return;
  }
  const { rangeLow, rangeHigh, exitPrice, entryPrice, entryTime, exitTime, inRange } = o;
  const hasRange = rangeLow != null && rangeHigh != null && rangeHigh > rangeLow;
  const vals = list.flatMap((c) => [c.h, c.l]);
  if (hasRange) vals.push(rangeLow!, rangeHigh!);
  if (exitPrice != null && exitPrice > 0) vals.push(exitPrice);
  // Log scale: ticks are geometric, so equal tick steps get equal height.
  const lg = Math.log;
  const vHi = Math.max(...vals);
  const vLo = Math.min(...vals);
  const pad = (lg(vHi) - lg(vLo)) * 0.08 || 0.01;
  const top = lg(vHi) + pad;
  const bot = lg(vLo) - pad;
  const py = (p: number) => cy + ((top - lg(p)) / (top - bot)) * ch;
  const t0 = list[0]!.t;
  const t1 = Math.max(list.at(-1)!.t, exitTime ?? 0);
  const px = (t: number) => cx + (t1 === t0 ? 0 : ((t - t0) / (t1 - t0)) * cw);
  const bw = Math.max(2, Math.min(12, (cw / list.length) * 0.6));

  if (hasRange) {
    const yh = py(rangeHigh!);
    const yl = py(rangeLow!);
    ctx.fillStyle = inRange === false ? 'rgba(255,122,122,0.10)' : 'rgba(79,227,176,0.10)';
    ctx.fillRect(cx, yh, cw, yl - yh);
    ctx.strokeStyle = inRange === false ? 'rgba(255,122,122,0.8)' : 'rgba(79,227,176,0.8)';
    ctx.lineWidth = 1.5;
    for (const yy of [yh, yl]) {
      ctx.beginPath();
      ctx.moveTo(cx, yy);
      ctx.lineTo(cx + cw, yy);
      ctx.stroke();
    }
  }

  if (entryPrice != null && entryPrice > 0 && lg(entryPrice) <= top && lg(entryPrice) >= bot) {
    ctx.setLineDash([6, 6]);
    ctx.strokeStyle = 'rgba(255,255,255,0.55)';
    ctx.beginPath();
    ctx.moveTo(cx, py(entryPrice));
    ctx.lineTo(cx + cw, py(entryPrice));
    ctx.stroke();
    ctx.setLineDash([]);
  }

  for (const c of list) {
    const up = c.c >= c.o;
    ctx.strokeStyle = up ? GREEN : RED;
    ctx.fillStyle = up ? GREEN : RED;
    const xm = px(c.t);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(xm, py(c.h));
    ctx.lineTo(xm, py(c.l));
    ctx.stroke();
    const yTop = py(Math.max(c.o, c.c));
    const yBot = py(Math.min(c.o, c.c));
    ctx.fillRect(xm - bw / 2, yTop, bw, Math.max(1.5, yBot - yTop));
  }

  const marker = (t: number | null, price: number | null, color: string): number | null => {
    if (t == null || !Number.isFinite(t)) return null;
    const xm = Math.min(cx + cw, Math.max(cx, px(t)));
    ctx.setLineDash([5, 5]);
    ctx.strokeStyle = 'rgba(190,200,255,0.65)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(xm, cy - 6);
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
  const xx = marker(exitTime, exitPrice, GREEN);
  ctx.font = `700 13px ${FONT}`;
  const tag = (xm: number, text: string): [number, number] => {
    const tw = ctx.measureText(text).width + 16;
    const x0 = Math.min(cx + cw - tw, Math.max(cx, xm - tw / 2));
    roundRect(ctx, x0, cy - 30, tw, 22, 11);
    ctx.fillStyle = 'rgba(10,12,20,0.85)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(190,200,255,0.6)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.fillText(text, x0 + 8, cy - 14);
    return [x0, x0 + tw];
  };
  // Tags kept apart: EXIT goes right of ENTRY; at the right edge ENTRY steps left instead.
  const wEntry = ctx.measureText('ENTRY').width + 16;
  const wExit = ctx.measureText('EXIT').width + 16;
  if (ex != null && xx != null) {
    const exitX0 = Math.min(cx + cw - wExit, Math.max(xx - wExit / 2, ex + wEntry / 2 + 6));
    tag(Math.min(ex, exitX0 - 6 - wEntry / 2), 'ENTRY');
    tag(exitX0 + wExit / 2, 'EXIT');
  } else if (ex != null) tag(ex, 'ENTRY');
  else if (xx != null) tag(xx, 'EXIT');

  ctx.fillStyle = MUTED;
  ctx.font = `700 16px ${FONT}`;
  const hiV = hasRange ? rangeHigh! : Math.max(...list.map((c) => c.h));
  const loV = hasRange ? rangeLow! : Math.min(...list.map((c) => c.l));
  ctx.fillText(`HIGH ${fmtPrice(hiV)}`, cx, y + h - 26);
  const lowText = `LOW ${fmtPrice(loV)}`;
  ctx.fillText(lowText, cx + cw - ctx.measureText(lowText).width, y + h - 26);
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

  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  const scale = Math.max(W / img.width, H / img.height);
  ctx.drawImage(img, (W - img.width * scale) / 2, (H - img.height * scale) / 2, img.width * scale, img.height * scale);
  const g = ctx.createLinearGradient(0, 0, W, 0);
  g.addColorStop(0, 'rgba(8,10,16,0.82)');
  g.addColorStop(0.45, 'rgba(8,10,16,0.55)');
  g.addColorStop(1, 'rgba(8,10,16,0.35)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);

  roundRect(ctx, 48, 36, 52, 52, 12);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();
  ctx.fillStyle = '#0B0D14';
  ctx.font = `800 34px ${FONT}`;
  ctx.fillText('U', 61, 75);
  ctx.fillStyle = '#FFFFFF';
  ctx.font = `800 26px ${FONT}`;
  ctx.fillText('BOT LP UNISWAP', 116, o.subtitle ? 60 : 72);
  if (o.subtitle) {
    ctx.fillStyle = MUTED;
    ctx.font = `600 15px ${FONT}`;
    ctx.fillText(o.subtitle, 116, 84);
  }

  ctx.fillStyle = '#FFFFFF';
  ctx.font = `800 34px ${FONT}`;
  ctx.fillText(o.pair.slice(0, 18), 48, 160);
  ctx.fillStyle = LABEL;
  ctx.font = `700 16px ${FONT}`;
  ctx.fillText('PNL (USD)', 48, 226);
  ctx.fillStyle = win ? GREEN : RED;
  const big = `${win ? '+' : '-'}$${Math.abs(o.pnlUsd).toFixed(2)}`;
  fitFont(ctx, big, 800, 86, 520);
  ctx.fillText(big, 44, 318);
  ctx.font = `700 30px ${FONT}`;
  const pct = o.pnlPct ?? 0;
  ctx.fillText(`${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`, 48, 362);

  const stats: [string, string][] = [
    ['DEPOSIT', o.depositUsd != null ? money(o.depositUsd) : '—'],
    ['EXIT VALUE', o.exitValueUsd != null ? money(o.exitValueUsd) : '—'],
    ['FEES', o.feesUsd != null ? money(o.feesUsd) : '—'],
    ['DURATION', o.durationText || '—'],
    ['STRATEGY', o.strategy || '—'],
    [o.binsLabel, o.bins ?? '—'],
  ];
  stats.forEach(([k, v], i) => {
    const sx = 48 + (i % 2) * 230;
    const sy = 420 + Math.floor(i / 2) * 78;
    ctx.fillStyle = LABEL;
    ctx.font = `700 15px ${FONT}`;
    ctx.fillText(k, sx, sy);
    ctx.fillStyle = '#FFFFFF';
    ctx.font = `800 26px ${FONT}`;
    ctx.fillText(v.slice(0, 14), sx, sy + 34);
  });
  ctx.strokeStyle = 'rgba(255,255,255,0.18)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(48, 628);
  ctx.lineTo(500, 628);
  ctx.stroke();
  ctx.fillStyle = MUTED;
  ctx.font = `700 14px ${FONT}`;
  ctx.fillText('LP POSITION RESULT', 48, 652);

  pill(ctx, o.exitLabel, W - 48, 36, { size: 17, alignRight: true, fill: 'rgba(0,0,0,0.2)' });
  if (o.chain) {
    // Same pill style as MANUAL EXIT, centered horizontally at the top.
    ctx.font = `700 17px ${FONT}`;
    const cw = ctx.measureText(o.chain).width + 17 * 1.6;
    pill(ctx, o.chain, (W - cw) / 2, 36, { size: 17, fill: 'rgba(0,0,0,0.2)' });
  }
  drawChart(ctx, 600, 104, 552, 500, o);
  ctx.fillStyle = MUTED;
  ctx.font = `600 16px ${FONT}`;
  ctx.fillText(o.closedAt, W - 48 - ctx.measureText(o.closedAt).width, 646);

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
