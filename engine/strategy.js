// Strategy detection for positions that were not opened through the bot.
// Classic DLMM: the deposit tx carries the strategy (add_liquidity_by_strategy*: Spot/Curve/BidAsk).
// DLMM Pro: no strategy on-chain (weights only), so it is read from the liquidity shape.
// Results are cached per position in STORE_DIR/strategy-cache.json (the deposit never changes).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";
import { BorshInstructionCoder } from "@coral-xyz/anchor";
import { IDL } from "@meteora-ag/dlmm";
import { getConnection } from "../rpcs.js";
import { log } from "../logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FILE = () => path.join(process.env.STORE_DIR || path.join(__dirname, ".."), "strategy-cache.json");
const DLMM_PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const coder = new BorshInstructionCoder(IDL);

function readCache() {
  try { return JSON.parse(fs.readFileSync(FILE(), "utf8")) || {}; } catch { return {}; }
}
function writeCache(c) {
  const tmp = `${FILE()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(c), { mode: 0o600 });
  fs.renameSync(tmp, FILE());
}

/** "BidAskImBalanced" / "SpotOneSide" / "CurveBalanced" → bid_ask / spot / curve. */
export function strategyFromType(name) {
  const n = String(name || "").toLowerCase();
  if (n.startsWith("bidask")) return "bid_ask";
  if (n.startsWith("spot")) return "spot";
  if (n.startsWith("curve")) return "curve";
  return null;
}

/** Strategy from a decoded DLMM instruction, or null. */
export function strategyFromIx(decoded) {
  if (!decoded || !/^add_liquidity_by_strategy/.test(decoded.name)) return null;
  const t = decoded.data?.liquidity_parameter?.strategy_parameters?.strategy_type;
  return t ? strategyFromType(Object.keys(t)[0]) : null;
}

/**
 * Pro positions: compare liquidity near the price with liquidity far from it.
 * Far side heavier = Bid-Ask, near side heavier = Curve, about flat = Spot.
 */
export function strategyFromShape(ranges, currentTick) {
  const list = (ranges || []).map((r) => ({ d: Math.abs((r.lower + r.upper) / 2 - currentTick), l: Number(r.liquidity) }))
    .filter((r) => Number.isFinite(r.l) && r.l > 0).sort((a, b) => a.d - b.d);
  if (list.length < 3) return list.length ? "spot" : null;
  const k = Math.max(1, Math.floor(list.length / 3));
  const avg = (xs) => xs.reduce((t, x) => t + x.l, 0) / xs.length;
  const ratio = avg(list.slice(-k)) / avg(list.slice(0, k));
  if (ratio > 1.5) return "bid_ask";
  if (ratio < 1 / 1.5) return "curve";
  return "spot";
}

/** First add_liquidity_by_strategy* of a classic position (oldest tx first). */
async function classicFromChain(position) {
  const conn = getConnection();
  const key = new PublicKey(position);
  let sigs = [];
  let before;
  for (let page = 0; page < 3; page++) { // a position rarely has more than a few txs
    const batch = await conn.getSignaturesForAddress(key, { limit: 1000, before }, "confirmed");
    sigs = sigs.concat(batch);
    if (batch.length < 1000) break;
    before = batch.at(-1).signature;
  }
  for (const s of sigs.reverse().slice(0, 10)) {
    if (s.err) continue;
    const tx = await conn.getTransaction(s.signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
    if (!tx) continue;
    const keys = tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta?.loadedAddresses });
    for (const ix of tx.transaction.message.compiledInstructions) {
      if (keys.get(ix.programIdIndex)?.toBase58() !== DLMM_PROGRAM) continue;
      let decoded = null;
      try { decoded = coder.decode(Buffer.from(ix.data)); } catch {}
      const st = strategyFromIx(decoded);
      if (st) return st;
    }
  }
  return null;
}

/** Strategy for a position snapshot `p` (uses the bot's own record first). Never throws. */
export async function detectStrategy(p) {
  if (p.strategy) return p.strategy;
  if (p.kind === "pro") return strategyFromShape(p.tick_ranges, p.active_tick);
  const cache = readCache();
  if (cache[p.position]) return cache[p.position];
  try {
    const st = await classicFromChain(p.position);
    if (st) { cache[p.position] = st; writeCache(cache); }
    return st;
  } catch (e) {
    log("strategy_warn", `${String(p.position).slice(0, 8)}: ${e.message}`);
    return null;
  }
}
