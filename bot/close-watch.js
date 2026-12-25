// Close watcher: notices positions closed outside the bot (e.g. on the Meteora web app)
// and tells the user once. State: STORE_DIR/close-watch.json (mode 0600).
//
// A position counts as closed outside only when it is gone from the wallet scan for two
// scans in a row AND its account no longer exists on-chain, so an RPC hiccup or a failed
// Pro scan can never produce a false notification.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";
import { getConnection } from "../rpcs.js";
import { listWallets, activeAddress } from "../wallets.js";
import { computePositions } from "../engine/pnl.js";
import { removePosition } from "../store.js";
import { removeAutoCfg } from "../auto-flip.js";
import { sendMessage } from "../telegram.js";
import { log } from "../logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FILE = () => path.join(process.env.STORE_DIR || path.join(__dirname, ".."), "close-watch.json");
const MISSING_SCANS = 2;

function read() {
  try {
    const d = JSON.parse(fs.readFileSync(FILE(), "utf8"));
    return d && typeof d.wallets === "object" ? d : { wallets: {} };
  } catch {
    return { wallets: {} };
  }
}

function write(d) {
  const tmp = `${FILE()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE());
}

/** Called when the bot closes a position itself, so the watcher stays quiet about it. */
const closedByBot = new Set();
export function forgetWatched(position) {
  closedByBot.add(position); // also covers a scan that was already running in parallel
  const d = read();
  let changed = false;
  for (const w of Object.values(d.wallets)) if (w.positions?.[position]) { delete w.positions[position]; changed = true; }
  if (changed) write(d);
}

/**
 * Pure diff step (unit tested). `known`: { [pos]: { pair, pool, kind, missing } }.
 * Returns the next map plus candidates that have been missing long enough to be checked on-chain.
 */
export function diffWatch(known, current, seeded) {
  const next = {};
  const candidates = [];
  const seen = new Set(current.map((p) => p.position));
  for (const p of current) next[p.position] = { pair: p.pair, pool: p.pool, kind: p.kind || "dlmm", missing: 0 };
  if (!seeded) return { next, candidates };
  for (const [pos, k] of Object.entries(known)) {
    if (seen.has(pos)) continue;
    const missing = (k.missing || 0) + 1;
    if (missing >= MISSING_SCANS) candidates.push({ position: pos, ...k });
    next[pos] = { ...k, missing };
  }
  return { next, candidates };
}

export const closedText = (pair) => `📕 ${pair || "Posisi"} tidak lagi on-chain.\nDitutup di luar bot - dihapus dari daftar pantau.`;

async function scanWallet(address, d, notify, accountExists, scan) {
  const w = d.wallets[address] || { seeded: false, positions: {} };
  const res = await scan(address); // throws on RPC failure → cycle skipped
  if (res.partial) return; // part of the scan failed: never treat missing positions as closed
  const { next, candidates } = diffWatch(w.positions || {}, res.positions || [], w.seeded);
  for (const c of candidates) {
    let exists;
    try {
      exists = await accountExists(c.position);
    } catch (e) {
      log("close_watch_warn", `${c.position.slice(0, 8)}: ${e.message}`);
      continue; // keep it, try again next scan
    }
    if (exists) {
      // Still on-chain but not in this wallet anymore (e.g. NFT moved): stop watching quietly.
      log("close_watch", `${c.position.slice(0, 8)} left wallet ${address.slice(0, 6)} but account still exists`);
      delete next[c.position];
      continue;
    }
    delete next[c.position];
    if (closedByBot.has(c.position)) continue; // closed through the bot: no "outside" notice
    if (address === activeAddress()) removePosition(c.position);
    removeAutoCfg(c.position);
    log("close_watch", `${c.position.slice(0, 8)} (${c.pair}) closed outside the bot`);
    await notify(closedText(c.pair));
  }
  d.wallets[address] = { seeded: true, positions: next };
}

/** One pass over every saved wallet. Exported for tests. */
export async function runCloseWatch({ notify = sendMessage, wallets = () => listWallets().wallets, accountExists, scan = computePositions } = {}) {
  const exists = accountExists || (async (pos) => (await getConnection().getAccountInfo(new PublicKey(pos), "confirmed")) !== null);
  for (const address of wallets()) {
    const d = read(); // re-read: the bot may have closed something in between
    try {
      await scanWallet(address, d, notify, exists, scan);
      write(d);
    } catch (e) {
      log("close_watch_warn", `${address.slice(0, 6)}: ${e.message}`);
    }
  }
}

export function startCloseWatch(intervalMs = 30_000) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await runCloseWatch(); } catch (e) { log("close_watch_error", e.message); } finally { running = false; }
  };
  setTimeout(tick, 5_000);
  return setInterval(tick, intervalMs);
}
