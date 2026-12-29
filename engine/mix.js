// Custom DLMM Pro strategy = a drawn shape per side, like the Meteora web Shape editor: 16 columns
// per side, each 0..8 boxes high. The SOL side (below price) and the token side (above price) are
// drawn separately. Heights are stored near price first (column 1 touches the price).
// The key is self-contained ("k" + 16 digits SOL + 16 digits token), so a position or Auto config
// keeps its shape even after the named custom is deleted from Settings.

export const CELLS = 16; // columns per side, like the web grid
export const MAX_H = 8; // boxes per column

const ramp = Array.from({ length: CELLS }, (_, i) => Math.round(1 + ((MAX_H - 1) * i) / (CELLS - 1)));
/** "Start from" presets of the web editor, per side (near price -> far). */
export const PRESETS = {
  spot: Array(CELLS).fill(MAX_H),
  curve: [...ramp].reverse(),
  bid_ask: ramp,
};

const validSide = (h) => Array.isArray(h) && h.length === CELLS && h.every((v) => Number.isInteger(v) && v >= 0 && v <= MAX_H) && h.some((v) => v > 0);

/** { sol, token } heights -> key, or null when a side is empty / malformed. */
export const shapeKey = (s) => (validSide(s?.sol) && validSide(s?.token) ? `k${s.sol.join("")}${s.token.join("")}` : null);

/** Key -> { sol, token } heights (near price first), or null when it is not a custom shape key. */
export function parseShape(key) {
  const m = /^k([0-8]{16})([0-8]{16})$/.exec(String(key || ""));
  if (!m) return null;
  const s = { sol: [...m[1]].map(Number), token: [...m[2]].map(Number) };
  return validSide(s.sol) && validSide(s.token) ? s : null;
}

/** Screen column (0 = left) -> stored index. SOL is drawn far..near (price on its right), token near..far. */
export const storeIndex = (side, screenCol) => (side === "sol" ? CELLS - 1 - screenCol : screenCol);
/** Heights in screen order (left to right). */
export const screenOrder = (side, h) => Array.from({ length: CELLS }, (_, c) => h[storeIndex(side, c)]);

const BLOCKS = ["·", "▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
/** One-line preview like the web grid: SOL far..near ┊ token near..far. */
export const shapeText = (s) => `${screenOrder("sol", s.sol).map((v) => BLOCKS[v]).join("")}┊${s.token.map((v) => BLOCKS[v]).join("")}`;

/** Full picture, MAX_H rows: SOL far..near ┊ token near..far. */
export function shapeChart(s) {
  const left = screenOrder("sol", s.sol);
  const lines = [];
  for (let r = MAX_H; r >= 1; r--) {
    const row = (cols) => cols.map((v) => (v >= r ? "█" : "·")).join("");
    lines.push(`${row(left)}┊${row(s.token)}`);
  }
  return lines.join("\n");
}

/** Tapping box `row` (1 = bottom) of a column: a filled box goes away with the ones above it, an empty box fills up to it. */
export const toggleBox = (height, row) => (height >= row ? row - 1 : row);

/** Box column that covers range column `d` (0 = next to the price) of a range `n` columns wide. */
export const cellFor = (d, n) => Math.min(CELLS - 1, Math.floor(((d + 0.5) * CELLS) / n));
