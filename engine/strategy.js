// Strategy detection for positions that were not opened through the bot.
// Classic DLMM: the deposit tx carries the strategy (add_liquidity_by_strategy*: Spot/Curve/BidAsk).
// DLMM Pro: no strategy on-chain (weights only), so it is read from the liquidity shape.
// Results are cached per position in STORE_DIR/strategy-cache.json (the deposit never changes).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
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
 * Pro positions: Meteora web stacks several ranges on top of each other (Bid-Ask = 8 ranges
 * sharing the edge far from price, Curve = 8 sharing the edge at price, Spot = 1), each with the
 * same liquidity. So the shape is the summed depth per price segment, not the liquidity of each
 * range. Deeper far from price = Bid-Ask (Wave when the layers carry different weights), deeper
 * near price = Curve, flat = Spot.
 */
export function strategyFromShape(ranges, currentTick) {
  const list = (ranges || []).map((r) => ({ lower: Number(r.lower), upper: Number(r.upper), l: Number(r.liquidity) }))
    .filter((r) => Number.isFinite(r.l) && r.l > 0 && r.upper > r.lower);
  if (!list.length) return null;
  if (list.length === 1) return "spot";
  const edges = [...new Set(list.flatMap((r) => [r.lower, r.upper]))].sort((a, b) => a - b);
  const segs = [];
  for (let k = 0; k < edges.length - 1; k++) {
    const a = edges[k], b = edges[k + 1];
    const depth = list.filter((r) => r.lower <= a && r.upper >= b).reduce((t, r) => t + r.l, 0);
    if (depth > 0) segs.push({ d: Math.abs((a + b) / 2 - currentTick), w: b - a, depth });
  }
  if (segs.length < 2) return "spot";
  segs.sort((x, y) => x.d - y.d);
  // Compare the price-width-weighted depth of the nearest and the farthest third of the range.
  const total = segs.reduce((t, x) => t + x.w, 0);
  const band = (from) => {
    let left = total / 3, sum = 0, w = 0;
    for (const x of from) { if (left <= 0) break; const take = Math.min(x.w, left); sum += x.depth * take; w += take; left -= take; }
    return sum / w;
  };
  const ratio = band([...segs].reverse()) / band(segs);
  if (ratio > 1.3) {
    const ls = list.map((r) => r.l), equal = Math.max(...ls) / Math.min(...ls) < 1.01;
    return equal || list.length < 3 ? "bid_ask" : "wave";
  }
  if (ratio < 1 / 1.3) return "curve";
  return "spot";
}

const isZero = (v) => v == null || (typeof v === "object" && typeof v.isZero === "function" ? v.isZero() : Number(v) === 0);

/**
 * Strategy of one funded `rebalance_liquidity` add (Meteora web opens positions with it).
 * Amount per bin = base + delta x distance from the active bin; bit_flag masks 4 / 8 mark a
 * negative delta_x / delta_y. Flat = Spot, growing away from price = Bid-Ask, shrinking = Curve.
 * Unfunded adds (layout only) return null and are ignored by the caller.
 */
export function strategyFromRebalanceAdd(add) {
  const flag = Number(add?.bit_flag ?? add?.bitFlag ?? 0);
  const dx = add?.delta_x ?? add?.deltaX, dy = add?.delta_y ?? add?.deltaY;
  const fundedX = !isZero(add?.x0) || !isZero(dx), fundedY = !isZero(add?.y0) || !isZero(dy);
  const signs = [];
  if (fundedX) signs.push(isZero(dx) ? 0 : flag & 4 ? -1 : 1);
  if (fundedY) signs.push(isZero(dy) ? 0 : flag & 8 ? -1 : 1);
  if (!signs.length) return "none";
  if (signs.every((x) => x === 0)) return "spot";
  if (signs.every((x) => x > 0)) return "bid_ask";
  if (signs.every((x) => x < 0)) return "curve";
  return null;
}

/** Strategy of a list of opening instructions: explicit strategy enum first, else every funded rebalance add must agree. */
export function strategyFromOpening(decodedIxs) {
  const seen = new Set();
  for (const d of decodedIxs) {
    const st = strategyFromIx(d);
    if (st) return st;
    if (d?.name === "rebalance_liquidity") {
      for (const add of d.data?.params?.adds || []) {
        const r = strategyFromRebalanceAdd(add);
        if (r === null) return null; // mixed slopes: unknown, do not guess
        if (r !== "none") seen.add(r);
      }
    }
  }
  return seen.size === 1 ? [...seen][0] : null;
}

/** Decoded DLMM instructions of one tx (works for legacy, v0 and v1 via raw base64). */
async function dlmmIxsOf(conn, signature) {
  const r = await conn._rpcRequest("getTransaction", [signature, { maxSupportedTransactionVersion: 1, encoding: "base64", commitment: "confirmed" }]);
  const tx = r?.result;
  if (!tx) return [];
  const msg = VersionedTransaction.deserialize(Buffer.from(tx.transaction[0], "base64")).message;
  const lk = tx.meta?.loadedAddresses || {};
  const keys = msg.getAccountKeys({ accountKeysFromLookups: { writable: (lk.writable || []).map((a) => new PublicKey(a)), readonly: (lk.readonly || []).map((a) => new PublicKey(a)) } });
  const out = [];
  for (const ix of msg.compiledInstructions) {
    if (keys.get(ix.programIdIndex)?.toBase58() !== DLMM_PROGRAM) continue;
    try { const d = coder.decode(Buffer.from(ix.data)); if (d) out.push(d); } catch {}
  }
  return out;
}

/** Strategy of a classic position from its opening txs (oldest first, first funded slot only). */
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
  const opening = [];
  let slot = null;
  for (const s of sigs.reverse().slice(0, 10)) {
    if (s.err) continue;
    if (slot != null && s.slot !== slot) break; // later txs are top-ups, not the opening shape
    let ixs = [];
    try { ixs = await dlmmIxsOf(conn, s.signature); } catch (e) { log("strategy_warn", `${String(position).slice(0, 8)} tx ${s.signature.slice(0, 8)}: ${e.message}`); continue; }
    const funding = ixs.filter((d) => /^add_liquidity|^rebalance_liquidity/.test(d.name));
    if (!funding.length) continue;
    slot = s.slot;
    opening.push(...funding);
  }
  return opening.length ? strategyFromOpening(opening) : null;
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
