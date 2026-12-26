// Auto Withdraw & Add: per-position config + the flip trigger.
// Stored in STORE_DIR/auto-flip.json (mode 0600), keyed by position address.
//
// Trigger rule (agreed with bos):
//  - Each flip stores the active bin at that moment as the anchor.
//  - Token side: flip again only when price has moved DOWN past the anchor by at
//    least `binMove` bins (new token-only bins appeared). Moving up never flips,
//    and coming back down without passing anchor - binMove does not flip either.
//  - SOL side mirrors it: flip only when price has moved UP past anchor + binMove.
//  - The first flip after enabling fires as soon as `binMove` bins of the asset
//    exist (anchor starts at the active bin when auto is enabled).
//  - DLMM Pro has no bins. Its step is one tick-spacing column (the active column a flip
//    cuts at), and its size differs per pool (GOAT-SOL: 2.59%), so "10 bins" there would
//    silently mean a ~23% move. Pro positions use `movePct` (price move in %) instead,
//    converted to whole columns of that pool's tick spacing on every check.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FILE = () => path.join(process.env.STORE_DIR || __dirname, "auto-flip.json");
export const DEFAULT_CFG = { enabled: false, asset: "token", strategy: "bid_ask", binMove: 10, movePct: 10 };
export const BIN_MOVE_CHOICES = [3, 5, 10, 15, 20, 30];
export const MOVE_PCT_CHOICES = [3, 5, 10, 15, 20, 30];

const LN_TICK = Math.log(1.0001); // 1 tick = 0.01% price

/** DLMM Pro: price move in % -> whole tick-spacing columns (at least 1). Token side waits
 * for a drop, SOL side for a rise. 0 when the input is unusable (then nothing flips). */
export function columnsForPct(pct, spacing, side) {
  const p = Number(pct) / 100;
  if (!(p > 0) || p >= 1 || !(spacing > 0)) return 0;
  const ticks = side === "sol" ? Math.log(1 + p) / LN_TICK : -Math.log(1 - p) / LN_TICK;
  return Math.max(1, Math.round(ticks / spacing));
}

/** Price change in % for a move of `columns` (negative = down). */
export const priceMovePct = (columns, spacing) => (1.0001 ** (columns * spacing) - 1) * 100;

/** Steps (bins, or columns on Pro) a side must move past its anchor before it flips again. */
export function moveSteps(cfg, side, spacing) {
  return cfg.kind === "pro" ? columnsForPct(cfg.movePct, spacing, side) : cfg.binMove;
}

function read() {
  try {
    const d = JSON.parse(fs.readFileSync(FILE(), "utf8"));
    return d && typeof d === "object" && d.positions ? d : { positions: {} };
  } catch {
    return { positions: {} };
  }
}

function write(d) {
  const tmp = `${FILE()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE());
}

export function getAutoCfg(position) {
  return { ...DEFAULT_CFG, ...(read().positions[position] || {}) };
}

export function setAutoCfg(position, patch) {
  const d = read();
  d.positions[position] = { ...DEFAULT_CFG, ...(d.positions[position] || {}), ...patch };
  write(d);
  return d.positions[position];
}

export function removeAutoCfg(position) {
  const d = read();
  if (!d.positions[position]) return false;
  delete d.positions[position];
  write(d);
  return true;
}

export function listEnabled() {
  return Object.entries(read().positions)
    .filter(([, c]) => c.enabled)
    .map(([position, c]) => ({ position, ...DEFAULT_CFG, ...c }));
}

/** Sides to process for an asset choice. */
export const sidesFor = (asset) => (asset === "both" ? ["token", "sol"] : [asset === "sol" ? "sol" : "token"]);

/** True when `side` should be flipped now, given its anchor (active bin at last flip / enable). */
export function shouldFlip({ side, activeBin, anchor, binMove }) {
  if (!Number.isFinite(activeBin) || !Number.isFinite(anchor) || !(binMove > 0)) return false;
  return side === "token" ? activeBin <= anchor - binMove : activeBin >= anchor + binMove;
}
