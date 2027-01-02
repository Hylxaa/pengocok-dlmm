// Pool picker card (image): DLMM column left, DLMM Pro column right, each sorted by TVL.
// Same data as the text list; numbers match the pool buttons under the photo.
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createCanvas, GlobalFonts } from "@napi-rs/canvas";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
let fontReady = false;
function ensureFonts() {
  if (fontReady) return;
  const p = path.join(ROOT, "fonts", "Oxanium-VariableFont.ttf");
  try { if (fs.existsSync(p)) GlobalFonts.registerFromPath(p, "Oxanium"); } catch {}
  fontReady = true;
}
const FONT = "Oxanium, 'DejaVu Sans', sans-serif";

const W = 1200;
const GREEN = "#4FE3B0", BLUE = "#7AA7FF", MUTED = "rgba(255,255,255,0.55)", LABEL = "rgba(255,255,255,0.75)";

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

const usd = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return "-";
  const f = (x, s) => `$${Number(x.toFixed(x >= 100 ? 0 : 1))}${s}`;
  if (n >= 1e9) return f(n / 1e9, "B");
  if (n >= 1e6) return f(n / 1e6, "M");
  if (n >= 1e3) return f(n / 1e3, "K");
  return n >= 1 ? `$${Math.round(n)}` : "<$1";
};
const pct = (v) => (v == null || !Number.isFinite(Number(v)) ? "-" : `${Number(Number(v).toFixed(2))}%`);

/** Which token LPs earn fees in (pool_config.collect_fee_mode): 1 = token Y only, else both. Real symbols, no jargon. */
export function feeModeLabel(p) {
  const mode = p?.collect_fee_mode;
  if (mode === 1) return "Quote";
  if (mode === 0) return "Base + Quote";
  return null;
}

const ROW_H = 128, HEAD_H = 150, COL_HEAD = 64, PAD = 40, GAP = 24;

function drawColumn(ctx, x, y, w, title, accent, pools, start, kind, maxTvl) {
  // column header (colored dot instead of emoji: the server has no color-emoji font)
  ctx.beginPath();
  ctx.arc(x + 14, y + 26, 8, 0, Math.PI * 2);
  ctx.fillStyle = accent;
  ctx.fill();
  ctx.font = `800 26px ${FONT}`;
  ctx.fillText(title, x + 32, y + 34);
  ctx.fillStyle = MUTED;
  ctx.font = `600 16px ${FONT}`;
  const cnt = `${pools.length} pool`;
  ctx.fillText(cnt, x + w - ctx.measureText(cnt).width - 6, y + 34);
  let cy = y + COL_HEAD;
  if (!pools.length) {
    ctx.fillStyle = MUTED;
    ctx.font = `600 20px ${FONT}`;
    ctx.fillText("No pools", x + 6, cy + 40);
    return;
  }
  pools.forEach((p, i) => {
    roundRect(ctx, x, cy, w, ROW_H - 12, 14);
    ctx.fillStyle = "rgba(255,255,255,0.045)";
    ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.08)";
    ctx.lineWidth = 1;
    ctx.stroke();
    // number badge
    roundRect(ctx, x + 14, cy + 16, 44, 44, 10);
    ctx.fillStyle = accent;
    ctx.fill();
    ctx.fillStyle = "#0B0D14";
    ctx.font = `800 22px ${FONT}`;
    const num = String(start + i);
    ctx.fillText(num, x + 36 - ctx.measureText(num).width / 2, cy + 46);
    // name + params
    ctx.fillStyle = "#FFFFFF";
    ctx.font = `800 22px ${FONT}`;
    let name = String(p.name || "?");
    while (ctx.measureText(name).width > w * 0.42 && name.length > 4) name = `${name.slice(0, -2)}…`;
    ctx.fillText(name, x + 72, cy + 36);
    ctx.fillStyle = LABEL;
    ctx.font = `600 16px ${FONT}`;
    const step = kind === "pro" ? `Tick ${p.tick_spacing ?? "-"}` : `Bin ${p.bin_step ?? "-"}`;
    ctx.fillText(`${step}  ·  Fee ${pct(p.fee_pct)}`, x + 72, cy + 62);
    // fee token pill only on quote-only pools ("Q"); base + quote pools need no pill
    const mode = p.collect_fee_mode === 1 ? "Q" : null;
    if (mode) {
      ctx.font = `700 14px ${FONT}`;
      const tw = ctx.measureText(mode).width;
      roundRect(ctx, x + 72, cy + 74, tw + 20, 24, 12);
      ctx.fillStyle = p.collect_fee_mode === 1 ? "rgba(122,167,255,0.18)" : "rgba(79,227,176,0.16)";
      ctx.fill();
      ctx.fillStyle = p.collect_fee_mode === 1 ? BLUE : GREEN;
      ctx.fillText(mode, x + 82, cy + 91);
    }
    // TVL / Vol 24h / Fee 24h on the right
    ctx.textAlign = "right";
    ctx.fillStyle = "#FFFFFF";
    ctx.font = `800 22px ${FONT}`;
    ctx.fillText(`TVL ${usd(p.tvl)}`, x + w - 16, cy + 36);
    ctx.fillStyle = LABEL;
    ctx.font = `600 16px ${FONT}`;
    ctx.fillText(`Vol 24h ${usd(p.volume_24h)}`, x + w - 16, cy + 62);
    ctx.fillStyle = accent;
    ctx.font = `700 16px ${FONT}`;
    ctx.fillText(`Fee 24h ${usd(p.fees_24h)}`, x + w - 16, cy + 88);
    ctx.textAlign = "left";
    // TVL bar relative to the largest pool on the card
    const share = maxTvl > 0 ? Math.max(0, Math.min(1, (Number(p.tvl) || 0) / maxTvl)) : 0;
    roundRect(ctx, x + 14, cy + ROW_H - 20, w - 28, 4, 2);
    ctx.fillStyle = "rgba(255,255,255,0.08)";
    ctx.fill();
    if (share > 0) {
      roundRect(ctx, x + 14, cy + ROW_H - 20, Math.max(4, (w - 28) * share), 4, 2);
      ctx.fillStyle = accent;
      ctx.fill();
    }
    cy += ROW_H;
  });
}

/** PNG buffer of the pool picker. `token` = symbol for the title (optional). */
export function renderPoolCard(classic, pro, { token } = {}) {
  ensureFonts();
  const rows = Math.max(classic.length, pro.length, 1);
  const H = HEAD_H + COL_HEAD + rows * ROW_H + 70;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext("2d");
  const g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, "#0B0F1A");
  g.addColorStop(1, "#111827");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);

  // header
  roundRect(ctx, PAD, 36, 52, 52, 12);
  ctx.fillStyle = "#FFFFFF";
  ctx.fill();
  ctx.fillStyle = "#0B0D14";
  ctx.font = `800 34px ${FONT}`;
  ctx.fillText("M", PAD + 12, 75);
  ctx.fillStyle = "#FFFFFF";
  ctx.font = `800 30px ${FONT}`;
  ctx.fillText(token ? `PILIH POOL · ${token}` : "PILIH POOL", PAD + 68, 64);
  ctx.fillStyle = MUTED;
  ctx.font = `600 16px ${FONT}`;
  ctx.fillText("BOT DLMM METEORA · urut TVL terbesar", PAD + 68, 88);
  ctx.strokeStyle = "rgba(255,255,255,0.12)";
  ctx.beginPath();
  ctx.moveTo(PAD, HEAD_H - 24);
  ctx.lineTo(W - PAD, HEAD_H - 24);
  ctx.stroke();

  const colW = (W - PAD * 2 - GAP) / 2;
  const maxTvl = Math.max(0, ...[...classic, ...pro].map((p) => Number(p.tvl) || 0));
  drawColumn(ctx, PAD, HEAD_H, colW, "DLMM", GREEN, classic, 1, "dlmm", maxTvl);
  drawColumn(ctx, PAD + colW + GAP, HEAD_H, colW, "DLMM PRO", BLUE, pro, classic.length + 1, "pro", maxTvl);

  ctx.fillStyle = MUTED;
  ctx.font = `600 15px ${FONT}`;
  ctx.fillText("Tap tombol nomor pool di bawah gambar untuk memilih.", PAD, H - 28);
  return canvas.toBuffer("image/png");
}
