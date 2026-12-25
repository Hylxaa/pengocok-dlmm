import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIR = process.env.STORE_DIR || __dirname;
const SETTINGS_PATH = () => path.join(DIR, "settings.json");
// Positions and history are kept per wallet (settings stay global).
// Before any wallet exists the legacy single-file paths are used.
let walletScope = () => null;
export function setWalletScope(fn) { walletScope = fn; }
const scoped = (name) => {
  const w = walletScope();
  return path.join(DIR, w ? `${name}.${w}.json` : `${name}.json`);
};
const POSITIONS_PATH = () => scoped("positions");
const HISTORY_PATH = () => scoped("history");

const DEFAULT_SETTINGS = {
  amountPresets: [1, 2, 4],
  rangePresets: [
    { down: 30, up: 0 },
    { down: 40, up: 0 },
    { down: 50, up: 0 },
  ],
  autoPnlCard: true, // send the PnL image automatically when a position is closed
  binPresets: [20, 40, 69], // range presets in bins below the price (deploy panel)
  pnlUnit: "usd", // 📊 Positions shows value / PnL / fees in "usd" or "sol" (toggle button)
};

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function loadSettings() {
  const s = readJson(SETTINGS_PATH(), null);
  if (!s) {
    writeJsonAtomic(SETTINGS_PATH(), DEFAULT_SETTINGS);
    return structuredClone(DEFAULT_SETTINGS);
  }
  return { ...structuredClone(DEFAULT_SETTINGS), ...s };
}

export function saveSettings(settings) {
  writeJsonAtomic(SETTINGS_PATH(), settings);
}

export function loadPositions() {
  return readJson(POSITIONS_PATH(), { positions: [] }).positions;
}

function savePositions(positions) {
  writeJsonAtomic(POSITIONS_PATH(), { positions });
}

export function addPosition(p) {
  const positions = loadPositions();
  positions.push(p);
  savePositions(positions);
}

export function removePosition(positionAddress) {
  savePositions(loadPositions().filter((p) => p.position !== positionAddress));
}

// ─── History posisi yang sudah ditutup ─────────────────────────
export function loadHistory() {
  return readJson(HISTORY_PATH(), { closed: [] }).closed;
}

export function addHistory(entry) {
  const closed = loadHistory();
  closed.push(entry);
  // batasi 200 entri terakhir agar file tidak membengkak
  writeJsonAtomic(HISTORY_PATH(), { closed: closed.slice(-200) });
}

export function setAlerted(positionAddress, alerted) {
  const positions = loadPositions();
  const found = positions.find((p) => p.position === positionAddress);
  if (found) {
    found.alerted = alerted;
    savePositions(positions);
  }
}
