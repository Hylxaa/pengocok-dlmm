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
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FILE = () => path.join(process.env.STORE_DIR || __dirname, "auto-flip.json");
export const DEFAULT_CFG = { enabled: false, asset: "token", strategy: "bid_ask", binMove: 10 };
export const BIN_MOVE_CHOICES = [3, 5, 10, 15, 20, 30];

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
