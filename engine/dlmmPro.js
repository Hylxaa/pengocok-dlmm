// DLMM Pro engine (tick-based pools): detect positions, claim, exit, and Withdraw & Add.
//
// A Pro position is an NFT plus up to 45 slots; each slot is one range [lower, upper)
// of ticks that may overlap other slots. Withdraw & Add mirrors the classic DLMM flip:
//  - token side: the part of every slot ABOVE the active column holds only token.
//    Slots fully above price are withdrawn whole. A slot that straddles price is cut at
//    the active column: its liquidity comes out, the lower part (SOL + active column)
//    goes straight back as a slot with the same liquidity, and the token from the upper
//    part is re-added above price with the chosen strategy.
//  - SOL side mirrors it below price.
// The overall range stays the same, nothing is sold, the position is never closed.
// Withdrawing credits pending fees, so fees are claimed in the same step.
import { ComputeBudgetProgram, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import BN from "bn.js";
import Decimal from "decimal.js";
import { getConnection, getPinnedConnection } from "../rpcs.js";
import { getActiveKeypair } from "../wallets.js";
import { log } from "../logger.js";
import { parseShape, cellFor } from "./mix.js";

export const PRO_PROGRAM_ID = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";
export const PRO_API = "https://dlmm-pro.datapi.meteora.ag";
export const MAX_SLOTS = 45;
/** ln(1.0001) / ln(1.01): converts a tick (0.01% step) into a 1%-step bin index. */
export const TICK_TO_BIN = Math.log(1.0001) / Math.log(1.01);
const SOL_MINT = "So11111111111111111111111111111111111111112";
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const TX_LIMIT = 1232;
const CU_LIMIT = 1_400_000;
const RENT_RESERVE = 15_000_000n; // lamports kept free for slot/tick rent and fees

let _sdk = null;
export async function proSdk() {
  if (!_sdk) _sdk = await import("@meteora-ag/dlmm-pro-sdk");
  return _sdk;
}

let _client = { conn: null, client: null };
async function proClient(conn) {
  if (_client.conn !== conn) {
    const s = await proSdk();
    _client = { conn, client: new s.DlmmProClient(conn, "confirmed") };
  }
  return _client.client;
}

const big = (v) => BigInt(v?.toString?.() ?? v ?? 0);
const bn = (v) => new BN(v.toString());
export const floorTo = (tick, spacing) => Math.floor(tick / spacing) * spacing;
const minBig = (...v) => v.reduce((a, b) => (b < a ? b : a));

// ─── Pure planning (unit tested) ────────────────────────────────

/**
 * Which slots a flip touches. `slots`: [{ index, lower, upper, unlocked: bigint, locked: bigint }].
 * Returns the slots to empty, the cut-off parts that go straight back (`keep`, merged when
 * identical) and the tick range the selected asset is re-added into (`target`).
 */
export function planProFlip(slots, cur, spacing, side) {
  const f = floorTo(cur, spacing);
  const c = f + spacing; // active column [f, c) is never flipped, like the active bin
  const take = [];
  const keepMap = new Map();
  const parts = [];
  for (const s of slots) {
    if (s.unlocked <= 0n || s.locked > 0n) continue; // locked/vesting liquidity cannot move
    if (side === "token") {
      if (cur < s.lower) {
        take.push(s);
        parts.push([s.lower, s.upper]);
      } else if (cur < s.upper && c < s.upper) {
        take.push(s);
        parts.push([c, s.upper]);
        const k = `${s.lower}:${c}`;
        keepMap.set(k, { lower: s.lower, upper: c, liquidity: (keepMap.get(k)?.liquidity ?? 0n) + s.unlocked });
      }
    } else if (cur >= s.upper) {
      take.push(s);
      parts.push([s.lower, s.upper]);
    } else if (cur >= s.lower && s.lower < f) {
      take.push(s);
      parts.push([s.lower, f]);
      const k = `${f}:${s.upper}`;
      keepMap.set(k, { lower: f, upper: s.upper, liquidity: (keepMap.get(k)?.liquidity ?? 0n) + s.unlocked });
    }
  }
  const target = take.length ? [Math.min(...parts.map((p) => p[0])), Math.max(...parts.map((p) => p[1]))] : null;
  return { take, keep: [...keepMap.values()], target, active: [f, c] };
}

/** Token (X) fees pending on the slots a flip takes; they are claimed by the withdraw. */
/**
 * How much of the withdrawn asset goes back in. Token side: everything the withdraw actually put
 * in the wallet (measured delta, so tokens already in the wallet are never touched) minus what the
 * kept parts need. Capping it to the pre-flip estimate left tokens behind whenever the estimate
 * ran low (real case: 89.2B of 634.9B token, 14%, stayed in the wallet and was not sold on exit).
 * SOL side keeps the estimate cap: the lamport delta also carries refunded slot rent and fees.
 */
/**
 * Reposition amount. `got` = what the exit returned (raw). `want` = what bos picked (raw), or null
 * for "everything that came out". More than `got` is topped up from the wallet, never past `free`
 * (balance minus the rent / fee reserve). Returns { amount, error }.
 */
export function repositionAmount({ got, want, free, pct = null, fmt = String }) {
  if (pct != null) {
    if (!(pct > 0 && pct <= 100)) return { error: "Persen harus 1-100" };
    const part = (got * BigInt(Math.round(pct * 100))) / 10000n;
    return { amount: part < free ? part : free };
  }
  if (want == null) return { amount: got < free ? got : free };
  if (want <= 0n) return { error: "Amount harus > 0" };
  if (want > free) return { error: `saldo kurang buat amount itu (maks ${fmt(free)})`, max: free };
  return { amount: want };
}

export function reAddAmount({ side, gotX, gotY, keepX, keepY, planAmount, ySol, lamports }) {
  if (side === "token") return gotX - keepX;
  // SOL side: everything that came out too. The estimate only guards against an unrelated
  // deposit landing between the two reads (far above what the withdraw could return).
  let amount = gotY - keepY;
  const sane = planAmount * 2n + 100_000_000n;
  if (amount > sane) amount = minBig(amount, planAmount);
  if (ySol) {
    const free = lamports - keepY - RENT_RESERVE;
    if (amount > free) amount = free;
  }
  return amount;
}

/**
 * Parts of cut slots that stay where they are, split at the CURRENT price so only the active
 * column [f, c) needs both tokens. The rest is one-sided: below price SOL only, above price token
 * only, so its exact deposit never depends on where inside the active column the price lands.
 * (One merged range from below price through the active column needed a token/SOL ratio that
 * shifted with the price: real case 2Dn7AiST left 1.13 of 2.04 SOL in the wallet.)
 */
export function splitKeep(keep, f, c) {
  const parts = new Map();
  const put = (lower, upper, liquidity, active = false) => {
    if (!(upper > lower) || liquidity <= 0n) return;
    const k = `${lower}:${upper}`;
    parts.set(k, { lower, upper, liquidity: (parts.get(k)?.liquidity ?? 0n) + liquidity, active });
  };
  for (const k of keep) {
    put(k.lower, Math.min(k.upper, f), k.liquidity);
    put(Math.max(k.lower, c), k.upper, k.liquidity);
    if (k.lower <= f && k.upper >= c) put(f, c, k.liquidity, true);
  }
  return [...parts.values()].sort((a, b) => a.lower - b.lower);
}

/**
 * Deposit caps for the kept parts. The active column gets what it needs (+0.2% slack, any
 * shortfall there is only that column). One-sided parts share the whole budget of their asset
 * (what the withdraw returned minus the active column), in proportion to what they held, so the
 * asset that is not being flipped goes back in full, fees included.
 * `need(part)` -> { x, y } for the part at its liquidity. Returns [{ lower, upper, maxX, maxY }].
 */
export function keepDeposits(parts, need, { budgetX, budgetY }) {
  const out = [];
  let leftX = budgetX, leftY = budgetY;
  const active = parts.find((p) => p.active);
  if (active) {
    const n = need(active);
    const maxX = n.x + n.x / 500n + 1n, maxY = n.y + n.y / 500n + 1n;
    out.push({ lower: active.lower, upper: active.upper, maxX, maxY, active: true });
    leftX -= maxX; leftY -= maxY;
  }
  const below = parts.filter((p) => !p.active && p.upper <= (active?.lower ?? Infinity) && need(p).y > 0n);
  const above = parts.filter((p) => !p.active && !below.includes(p) && need(p).x > 0n);
  const share = (list, key, left) => {
    if (!list.length || left <= 0n) return;
    const needs = list.map((p) => need(p)[key]);
    const total = needs.reduce((a, b) => a + b, 0n);
    let given = 0n;
    list.forEach((p, i) => {
      const amt = i === list.length - 1 ? left - given : (left * needs[i]) / total;
      given += amt;
      if (amt > 0n) out.push({ lower: p.lower, upper: p.upper, maxX: key === "x" ? amt : 0n, maxY: key === "y" ? amt : 0n });
    });
  };
  share(below, "y", leftY);
  share(above, "x", leftX);
  return out;
}

export function takenFeeX(slots, takeIdx) {
  const take = new Set(takeIdx);
  return (slots || []).reduce((sum, s) => (take.has(s.index) ? sum + big(s.feeX) : sum), 0n);
}

/**
 * Slots a flip can drop: the emptied ones plus slots that were already empty (old leftovers),
 * so the position does not run out of its 45 slots. At least one slot must stay.
 */
export function removableSlots(take, totalSlots, slots = []) {
  const set = new Set(take.map((s) => s.index));
  for (const s of slots) if (s.unlocked === 0n && s.locked === 0n) set.add(s.index);
  const idx = [...set].sort((a, b) => a - b);
  if (idx.length >= totalSlots) idx.pop();
  return idx;
}

export function poolPriceUi(sqrtPrice, decX, decY) {
  const r = new Decimal(sqrtPrice.toString()).div(new Decimal(2).pow(64));
  return r.pow(2).mul(new Decimal(10).pow(decX - decY));
}

// ─── Chain reads ────────────────────────────────────────────────

const mintCache = new Map();
async function mintInfo(conn, mint, programId) {
  const k = mint.toBase58();
  if (!mintCache.has(k)) {
    const { getMint } = await import("@solana/spl-token");
    mintCache.set(k, await getMint(conn, mint, "confirmed", programId));
  }
  return mintCache.get(k);
}

async function readState(pool_address, position_address, conn) {
  const s = await proSdk();
  const c = await proClient(conn);
  const poolPk = new PublicKey(pool_address);
  const posPk = new PublicKey(position_address);
  const { pool, positionArray, positions } = await c.state.fetchPoolAndPositionArray(poolPk, posPk);
  const slots = positions.map((p, index) => ({
    index,
    lower: p.tickLowerId,
    upper: p.tickUpperId,
    unlocked: big(p.unlockedLiquidity),
    locked: big(p.permanentLockedLiquidity) + big(p.vestingLiquidity),
    feeX: big(p.feePendingX),
    feeY: big(p.feePendingY),
  }));
  const tokenXProgram = s.getTokenProgram(pool.tokenXFlag);
  const tokenYProgram = s.getTokenProgram(pool.tokenYFlag);
  const [mintX, mintY] = await Promise.all([
    mintInfo(conn, pool.tokenXMint, tokenXProgram),
    mintInfo(conn, pool.tokenYMint, tokenYProgram),
  ]);
  return {
    s, c, conn, pool, poolPk, posPk, positionArray, slots,
    spacing: pool.tickSpacing,
    cur: pool.tickCurrentId,
    sqrt: pool.sqrtPrice,
    nftMint: positionArray.nftMint,
    withReward: s.isSupportExtension(pool.extensions, 0),
    tokenXProgram, tokenYProgram, mintX, mintY,
  };
}

const isPositionMissing = (msg) => /does not exist|not found|could not find|Invalid account|discriminator|does not belong/i.test(msg || "");

function amountsOf(st, lower, upper, liquidity) {
  const r = st.s.getAmountsFromLiquidity({
    tickCurrentId: st.cur, tickLowerId: lower, tickUpperId: upper,
    currentSqrtPrice: st.sqrt, liquidity: bn(liquidity),
  });
  return { x: big(r.amountX), y: big(r.amountY) };
}

const range = (lower, upper) => ({ tickLowerId: lower, tickUpperId: upper });

function baseAccounts(st, owner, tickRanges) {
  return {
    pool: st.poolPk, nftMint: st.nftMint, owner, signer: owner,
    tokenXMint: st.pool.tokenXMint, tokenYMint: st.pool.tokenYMint,
    tokenXProgram: st.tokenXProgram, tokenYProgram: st.tokenYProgram,
    tickRanges,
  };
}

// ─── Transactions ───────────────────────────────────────────────

const wsolAta = (owner) => PublicKey.findProgramAddressSync(
  [owner.toBuffer(), TOKEN_PROGRAM.toBuffer(), new PublicKey(SOL_MINT).toBuffer()], ATA_PROGRAM)[0];

/** SPL CloseAccount (9) on the owner's WSOL ATA, i.e. the SDK's SOL unwrap. */
function isWsolClose(ix, owner) {
  return ix.programId.equals(TOKEN_PROGRAM) && ix.data.length === 1 && ix.data[0] === 9 &&
    ix.keys[0]?.pubkey.equals(wsolAta(owner));
}

/** Join SDK transactions into one instruction list: single WSOL unwrap at the end, no duplicate ATA creates. */
export function mergeInstructions(txs, owner) {
  const out = [];
  const seen = new Set();
  let unwrap = null;
  for (const tx of txs) {
    for (const ix of tx.instructions) {
      if (ix.programId.equals(ComputeBudgetProgram.programId)) continue;
      if (isWsolClose(ix, owner)) { unwrap = ix; continue; }
      if (ix.programId.equals(ATA_PROGRAM)) {
        const key = ix.keys.map((k) => k.pubkey.toBase58()).join(",") + ix.data.toString("hex");
        if (seen.has(key)) continue;
        seen.add(key);
      }
      out.push(ix);
    }
  }
  if (unwrap) out.push(unwrap);
  return out;
}

function txSize(ixs, payer) {
  try {
    const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: CU_LIMIT }), ...ixs);
    tx.feePayer = payer;
    tx.recentBlockhash = PublicKey.default.toBase58();
    const msg = tx.serializeMessage();
    return msg.length + 1 + 64 * tx.compileMessage().header.numRequiredSignatures;
  } catch {
    return Infinity;
  }
}

async function sendIxs(conn, wallet, ixs, minContextSlot) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: CU_LIMIT }), ...ixs);
  return sendAndConfirmTransaction(conn, tx, [wallet], { commitment: "confirmed", ...(minContextSlot ? { minContextSlot } : {}) });
}

/**
 * Run a sequence of SDK tx builders. Tries one merged transaction first; when it does
 * not fit, each builder is rebuilt from fresh chain state and sent on its own.
 */
async function runSteps(conn, wallet, builders, sigs, minContextSlot) {
  const owner = wallet.publicKey;
  if (builders.length > 1) {
    const txs = [];
    for (const b of builders) txs.push(await b());
    const merged = mergeInstructions(txs, owner);
    if (txSize(merged, owner) <= TX_LIMIT) {
      sigs.push(await sendIxs(conn, wallet, merged, minContextSlot));
      return;
    }
  }
  for (const b of builders) {
    const tx = await b();
    sigs.push(await sendIxs(conn, wallet, mergeInstructions([tx], owner), minContextSlot));
  }
}

async function tokenBalance(conn, owner, mint) {
  const res = await conn.getTokenAccountsByOwner(owner, { mint }, "confirmed");
  return res.value.reduce((t, a) => t + a.account.data.readBigUInt64LE(64), 0n);
}

/** Wallet balances of X and Y (Y in lamports when the pool is quoted in native SOL). */
async function walletAmounts(conn, owner, st) {
  const lamports = BigInt(await conn.getBalance(owner, "confirmed"));
  const ySol = st.pool.tokenYMint.toBase58() === SOL_MINT;
  const [x, yTok] = await Promise.all([
    tokenBalance(conn, owner, st.pool.tokenXMint),
    ySol ? Promise.resolve(0n) : tokenBalance(conn, owner, st.pool.tokenYMint),
  ]);
  return { lamports, x, y: ySol ? lamports : yTok, ySol };
}

// ─── Public API ─────────────────────────────────────────────────

/** "pro" when the pool account belongs to the DLMM Pro program, else "dlmm". Read on-chain,
 * so Auto never depends on a cached position list to pick the engine. */
export async function poolKind(pool_address, conn = getConnection()) {
  const info = await conn.getAccountInfo(new PublicKey(pool_address), "confirmed");
  if (!info) throw new Error("Pool tidak ditemukan on-chain");
  return info.owner.toBase58() === PRO_PROGRAM_ID ? "pro" : "dlmm";
}

/** Active column index (tick / spacing), used as the "bin" for Auto, plus the pool's spacing. */
export async function getActiveColumnPro({ pool_address, withPrice = false }) {
  const conn = getConnection();
  const c = await proClient(conn);
  const pool = await c.state.fetchPool(new PublicKey(pool_address));
  const out = { binId: Math.floor(pool.tickCurrentId / pool.tickSpacing), tick: pool.tickCurrentId, spacing: pool.tickSpacing };
  if (withPrice) {
    const s = await proSdk();
    const [mx, my] = await Promise.all([
      mintInfo(conn, pool.tokenXMint, s.getTokenProgram(pool.tokenXFlag)),
      mintInfo(conn, pool.tokenYMint, s.getTokenProgram(pool.tokenYFlag)),
    ]);
    out.price = 1.0001 ** pool.tickCurrentId * 10 ** (mx.decimals - my.decimals);
  }
  return out;
}

/** Read-only plan for the confirm screen. */
export async function planWithdrawAddPro({ pool_address, position_address, side, conn = getConnection() }) {
  const st = await readState(pool_address, position_address, conn);
  const funded = st.slots.filter((s) => s.unlocked > 0n || s.locked > 0n);
  const plan = planProFlip(st.slots, st.cur, st.spacing, side);
  let amountRaw = 0n;
  for (const t of plan.take) {
    const a = amountsOf(st, t.lower, t.upper, t.unlocked);
    amountRaw += side === "token" ? a.x : a.y;
  }
  for (const k of plan.keep) {
    const a = amountsOf(st, k.lower, k.upper, k.liquidity);
    amountRaw -= side === "token" ? a.x : a.y;
  }
  if (amountRaw < 0n) amountRaw = 0n;
  // The withdraw also claims the taken slots' pending fees (a slot can only be dropped once
  // its fees are claimed). On a token flip those claimed token fees ride along upward, so
  // nothing is left behind in the wallet.
  let feeRaw = 0n;
  if (side === "token" && plan.take.length) {
    try {
      const idx = plan.take.map((t) => t.index);
      const f = await st.c.position.getClaimableFees({ pool: st.poolPk, nftMint: st.nftMint, bitmap: st.s.liquidityBitmap(idx) });
      feeRaw = takenFeeX(f.slots, idx);
    } catch (e) {
      log("flip_pro_warn", `fee read: ${e.message}`); // flip still works, fees stay in the wallet
    }
  }
  amountRaw += feeRaw;
  const removable = st.withReward ? [] : removableSlots(plan.take, st.slots.length, st.slots);
  const room = MAX_SLOTS - (st.slots.length - removable.length) - plan.keep.length;
  return {
    kind: "pro",
    side,
    st,
    lower: funded.length ? Math.min(...funded.map((s) => s.lower)) : null,
    upper: funded.length ? Math.max(...funded.map((s) => s.upper)) : null,
    activeBin: Math.floor(st.cur / st.spacing),
    activeTick: st.cur,
    spacing: st.spacing,
    price: poolPriceUi(st.sqrt, st.mintX.decimals, st.mintY.decimals).toSignificantDigits(12).toString(),
    binIds: plan.take.map((s) => s.index),
    take: plan.take,
    keep: plan.keep,
    target: plan.target,
    removable,
    room,
    amountRaw,
    feeRaw,
    decimals: side === "token" ? st.mintX.decimals : st.mintY.decimals,
    mint: (side === "token" ? st.pool.tokenXMint : st.pool.tokenYMint).toBase58(),
  };
}

const STRATEGY = { spot: "Spot", curve: "Curve", bid_ask: "BidAsk", wave: "Wave" };

/**
 * Withdraw the selected asset from a Pro position and re-add it with `strategy`.
 * Same result shape as the classic engine's withdrawAndAdd.
 */
export const FLIP_PRO_ATTEMPTS = 4;
const errText = (e) => `${e?.message || ""} ${(e?.logs || e?.transactionLogs || []).join(" ")}`;
/** A flip re-add that failed only because the price moved / the quote went stale: safe to rebuild. */
export function isRetryableFlipAdd(e) {
  // AmountIsZero (6039): the price crossed a whole column since the quote, so the kept part's cap
  // is for the asset that part no longer takes. Rebuilt on the fresh price it gets the right one.
  return isPriceMoved(e) || isStaleBlockhash(e) || /Error: insufficient funds|AmountIsZero|"Custom":6039\b|0x1797/i.test(errText(e));
}

/** Step 2 of a Pro flip on a fresh price: kept parts back + the strategy add (one atomic tx when it fits). */
async function flipProStep2({ conn, wallet, me, pool_address, position_address, plan, side, strategy, gotX, gotY, after, addTxs, attempt, beforeSend }) {
    const fresh = await readState(pool_address, position_address, conn);
    const sp = fresh.spacing;
    const f = floorTo(fresh.cur, sp);
    let [lo, hi] = plan.target;
    if (side === "token") lo = Math.max(lo, f + sp);
    else hi = Math.min(hi, f);

    // Kept parts go back with ALL of the asset that is not being flipped (see splitKeep).
    const parts = splitKeep(plan.keep, f, f + sp);
    const yFree = after.ySol ? minBig(gotY, after.lamports - RENT_RESERVE) : gotY;
    const keep = keepDeposits(parts, (p) => amountsOf(fresh, p.lower, p.upper, p.liquidity), {
      budgetX: side === "token" ? 0n : gotX,
      budgetY: side === "sol" ? 0n : yFree,
    }).map((k) => ({ ...k, capX: k.maxX, capY: k.maxY }));
    const keepX = keep.reduce((a, k) => a + k.capX, 0n);
    const keepY = keep.reduce((a, k) => a + k.capY, 0n);
    let amount = reAddAmount({ side, gotX, gotY, keepX, keepY, planAmount: plan.amountRaw, ySol: after.ySol, lamports: after.lamports });
    // Attempts 3-4: keep back 1 / 2 columns of price move so a price that keeps running still fits.
    const colBps = BigInt(Math.max(1, Math.round((1.0001 ** sp - 1) * 1e4)));
    const keepBack = BigInt(Math.max(0, Math.min(attempt - 2, 2))) * colBps;
    if (keepBack > 0n) amount = (amount * (10000n - keepBack)) / 10000n;
    if (lo >= hi) throw new Error(`Harga bergerak masuk ke range (tick ${fresh.cur}); aset disimpan di wallet`);
    if (amount <= 0n) throw new Error("Saldo hasil withdraw tidak terbaca");

    const start = fresh.slots.length;
    const room = MAX_SLOTS - start - keep.length;
    if (room < 1) throw new Error(`Slot posisi penuh (maks ${MAX_SLOTS} range); aset disimpan di wallet`);
    const s = fresh.s;
    // Same layers Meteora web builds for a one-sided deposit (token above / SOL below price).
    const shape = { ranges: meteoraProLayers({
      strategy, lower: lo, upper: hi, side: side === "token" ? "x" : "y",
      pool: { tickCurrentId: fresh.cur, tickSpacing: sp, sqrtPrice: fresh.sqrt },
      sqrtAt: (t) => s.getSqrtPriceFromTickId(t),
    }) };
    if (shape.ranges.length > room) throw new Error(`Butuh ${shape.ranges.length} range, sisa slot ${room}; aset disimpan di wallet`);
    const epoch = BigInt((await conn.getEpochInfo("confirmed")).epoch);
    const amountX = side === "token" ? amount : 0n;
    const amountY = side === "sol" ? amount : 0n;
    const multiplier = s.multiplierFromAmounts({
      ranges: shape.ranges, tickSpacing: sp, currentTickId: fresh.cur, currentSqrtPrice: fresh.sqrt,
      amountX: bn(amountX), amountY: bn(amountY), mintX: fresh.mintX, mintY: fresh.mintY, epoch,
    });
    if (multiplier.isZero()) throw new Error("Jumlah terlalu kecil untuk strategi ini; aset disimpan di wallet");
    const keepRanges = keep.map((k) => range(k.lower, k.upper));
    const stratRanges = shape.ranges.map((r) => range(r.tickLowerId, r.tickUpperId));
    const stratIdx = stratRanges.map((_, i) => start + keep.length + i);
    const byWeight = s.encodeAddLiquidityByWeight({
      ranges: shape.ranges, positionIndexes: stratIdx,
      maxAmountX: bn(amountX), maxAmountY: bn(amountY), multiplier,
    });
    byWeight.expectedLayoutVersion = null;

    const step2 = [
      () => fresh.c.position.expandPosition({
        pool: fresh.poolPk, signer: me, payer: me, owner: me, nftMint: fresh.nftMint,
        tickRanges: [...keepRanges, ...stratRanges],
      }).then((r) => r.tx),
      ...keep.map((k, i) => () => fresh.c.position.addLiquidityImbalance({
        ...baseAccounts(fresh, me, [keepRanges[i]]),
        parameters: {
          maxAmountX: k.capX > 0n ? bn(k.capX) : null,
          maxAmountY: k.capY > 0n ? bn(k.capY) : null,
          slippage: { sqrtPriceSlippage: null, minLiquidity: null },
          expectedLayoutVersion: null,
          index: start + i,
        },
      }).then((r) => r.tx)),
      () => fresh.c.position.addLiquidityByWeight({ ...baseAccounts(fresh, me, stratRanges), parameters: byWeight }).then((r) => r.tx),
    ];
    if (beforeSend) await beforeSend(attempt);
    await runSteps(conn, wallet, step2, addTxs);
    return { lo, hi, amount, stratRanges, keep, fresh, sp, shapeRanges: shape.ranges, stratIdx };
}

/** Rest of a Pro flip still in the wallet: worth another add above 0.1% of the flip (SOL: and > 0.002 SOL). */
export function proLeftover({ have, baseline, amount, side }) {
  const left = have - baseline;
  if (left <= 0n) return 0n;
  const min = amount / 1000n + (side === "sol" ? 2_000_000n : 0n);
  return left > min ? left : 0n;
}

/**
 * The kept part at the price takes its token/SOL mix from where the price is when the tx lands.
 * If the price moved inside the active column since the quote, it takes less of the flipped asset
 * than its cap, and that rest stayed in the wallet (real case 5if8RZHi: cap 12286378944, took
 * 5431320594, 6855058359 kYviW left = 6.1%). Put it on the strategy ranges that were just added.
 */
async function topUpProLeftover({ conn, wallet, me, pool_address, position_address, side, strategy, baseline, amount, res, addTxs }) {
  try {
    const st = await readState(pool_address, position_address, conn);
    const now = await walletAmounts(conn, me, st);
    const have = side === "token" ? now.x : now.ySol ? now.lamports - RENT_RESERVE - 10_000_000n : now.y;
    const left = proLeftover({ have, baseline, amount, side });
    if (left <= 0n) return;
    const s = st.s;
    const epoch = BigInt((await conn.getEpochInfo("confirmed")).epoch);
    const amountX = side === "token" ? left : 0n, amountY = side === "sol" ? left : 0n;
    const multiplier = s.multiplierFromAmounts({
      ranges: res.shapeRanges, tickSpacing: st.spacing, currentTickId: st.cur, currentSqrtPrice: st.sqrt,
      amountX: bn(amountX), amountY: bn(amountY), mintX: st.mintX, mintY: st.mintY, epoch,
    });
    if (multiplier.isZero()) return;
    const byWeight = s.encodeAddLiquidityByWeight({ ranges: res.shapeRanges, positionIndexes: res.stratIdx, maxAmountX: bn(amountX), maxAmountY: bn(amountY), multiplier });
    byWeight.expectedLayoutVersion = null;
    const sigs = [];
    await runSteps(conn, wallet, [() => st.c.position.addLiquidityByWeight({ ...baseAccounts(st, me, res.stratRanges), parameters: byWeight }).then((r) => r.tx)], sigs);
    addTxs.push(...sigs);
    res.amount += left;
    log("flip_pro", `top-up leftover ${left} ${side} (${res.stratRanges.length} ranges): ${sigs.join(", ")}`);
  } catch (e) {
    // The flip itself landed; a failed top-up only leaves that rest in the wallet.
    log("flip_pro_warn", `top-up leftover: ${String(e.message).split("\n")[0]}`);
  }
}

export async function withdrawAndAddPro({ pool_address, position_address, side, strategy, owner, beforeSend = null }) {
  if (!isProStrategy(strategy)) return { success: false, error: `Strategy tidak valid: ${strategy}` };
  const conn = getPinnedConnection(); // one RPC for the whole operation
  let plan;
  try {
    plan = await planWithdrawAddPro({ pool_address, position_address, side, conn });
  } catch (e) {
    return { success: false, error: e.message, position_missing: isPositionMissing(e.message) };
  }
  const what = side === "token" ? "token" : "SOL";
  if (!plan.take.length || plan.amountRaw <= 0n) {
    return { success: true, skipped: true, reason: `Tidak ada range ${what}-only untuk diproses.`, plan };
  }
  if (plan.room < 1) return { success: false, error: `Slot posisi penuh (maks ${MAX_SLOTS} range).`, plan };
  if (process.env.DRY_RUN === "true") return { success: true, dry_run: true, plan, message: "DRY RUN — no transaction sent" };

  const wallet = owner || getActiveKeypair();
  const me = wallet.publicKey;
  const st = plan.st;
  const removeTxs = [];
  const addTxs = [];
  let resume = null; // what a failed step 2 left in the wallet, for "🔁 Add ulang"
  try {
    // ── Step 1: withdraw the selected slots, claim fees, drop the emptied slots ──
    const before = await walletAmounts(conn, me, st);
    const takeIdx = plan.take.map((t) => t.index).sort((a, b) => a - b);
    const takeBy = new Map(plan.take.map((t) => [t.index, t]));
    const takeRanges = takeIdx.map((i) => range(takeBy.get(i).lower, takeBy.get(i).upper));
    const takeBitmap = st.s.liquidityBitmap(takeIdx);
    const step1 = [
      // By bps (bitmap only) instead of explicit liquidities: keeps the tx small with many ranges.
      () => st.c.position.removeLiquidityByBps({
        ...baseAccounts(st, me, takeRanges),
        parameters: { minAmountX: new BN(0), minAmountY: new BN(0), expectedLayoutVersion: null, bps: 10_000, bitmap: takeBitmap },
      }).then((r) => r.tx),
      () => st.c.position.claimFee({ ...baseAccounts(st, me, takeRanges), bitmap: takeBitmap }).then((r) => r.tx),
    ];
    if (plan.removable.length) {
      const rm = plan.removable;
      const slotBy = new Map(st.slots.map((x) => [x.index, x]));
      step1.push(() => st.c.position.removePosition({
        pool: st.poolPk, signer: me, owner: me, nftMint: st.nftMint, rentReceiver: me,
        tickRanges: rm.map((i) => range(slotBy.get(i).lower, slotBy.get(i).upper)),
        parameters: { expectedLayoutVersion: null, bitmap: st.s.liquidityBitmap(rm) },
      }).then((r) => r.tx));
    }
    await runSteps(conn, wallet, step1, removeTxs);
    log("flip_pro", `withdraw ${side} slots ${takeIdx.join(",")}: ${removeTxs.join(", ")}`);

    // ── Step 2: put the cut-off parts back, then re-add the asset with the strategy ──
    const after = await walletAmounts(conn, me, st);
    const gotX = after.x - before.x;
    // Lamport delta also carries tx fees and refunded slot rent; the plan amount caps it below.
    const gotY = after.y - before.y + (after.ySol ? 10_000n * BigInt(removeTxs.length) : 0n);
    resume = proResume(plan, gotX, gotY);
    // The add is built against one price. If the price moves before it lands (live token), the
    // kept part at the price needs another X/Y mix (ExceededSlippage 6019, real case 65kxbkVY) or
    // the strategy part needs more than the wallet holds. Step 2 is one atomic tx, so nothing
    // landed: rebuild on a fresh price and send again.
    let res = null;
    for (let attempt = 1; ; attempt++) {
      try {
        res = await flipProStep2({ conn, wallet, me, pool_address, position_address, plan, side, strategy, gotX, gotY, after, addTxs, attempt, beforeSend });
        break;
      } catch (e) {
        if (addTxs.length || attempt >= FLIP_PRO_ATTEMPTS || !isRetryableFlipAdd(e)) throw e;
        log("flip_pro", `add retry ${attempt}/${FLIP_PRO_ATTEMPTS - 1}: price moved (${isPriceMoved(e) ? "ExceededSlippage" : /insufficient funds/i.test(errText(e)) ? "insufficient funds" : /AmountIsZero|6039|0x1797/.test(errText(e)) ? "AmountIsZero" : "stale quote"})`);
        await sleep(300);
      }
    }
    log("flip_pro", `add ${side} ${strategy} ticks ${res.lo}..${res.hi} (${res.stratRanges.length} ranges, keep ${res.keep.length}): ${addTxs.join(", ")}`);
    await topUpProLeftover({ conn, wallet, me, pool_address, position_address, side, strategy, res, addTxs,
      baseline: side === "token" ? before.x : before.ySol ? before.lamports : before.y, amount: res.amount });
    const { lo, hi, amount, stratRanges, fresh, sp } = res;
    return {
      success: true, kind: "pro", plan,
      activeBin: Math.floor(fresh.cur / sp), activeTick: fresh.cur,
      range: [lo, hi], amountRaw: amount, ranges: stratRanges.length,
      remove_txs: removeTxs, add_txs: addTxs,
    };
  } catch (e) {
    log("flip_pro_error", e.message);
    const partial = removeTxs.length > 0 && addTxs.length === 0;
    return { success: false, error: e.message, partial, resume: partial ? resume : null, remove_txs: removeTxs, add_txs: addTxs, plan };
  }
}

/** JSON-safe record of what a failed step 2 must put back (kept parts + strategy part). */
function proResume(plan, gotX, gotY) {
  return {
    kind: "pro", side: plan.side, gotX: gotX.toString(), gotY: gotY.toString(), amountRaw: plan.amountRaw.toString(),
    target: plan.target, keep: plan.keep.map((k) => ({ lower: k.lower, upper: k.upper, liquidity: k.liquidity.toString() })),
  };
}

/**
 * "🔁 Add ulang" on Pro: run step 2 again from the record of a failed flip (no withdraw). The
 * amounts are capped by what the wallet holds now, so it never asks for more than is there.
 */
export async function readdPro({ pool_address, position_address, strategy, resume, owner }) {
  if (!isProStrategy(strategy)) return { success: false, error: `Strategy tidak valid: ${strategy}` };
  if (process.env.DRY_RUN === "true") return { success: true, dry_run: true, plan: { binIds: [] } };
  const conn = getPinnedConnection();
  const wallet = owner || getActiveKeypair();
  const me = wallet.publicKey;
  const addTxs = [];
  try {
    const st = await readState(pool_address, position_address, conn);
    const after = await walletAmounts(conn, me, st);
    const side = resume.side;
    const free = (v, have) => (BigInt(v) < have ? BigInt(v) : have);
    const gotX = free(resume.gotX, after.x);
    const gotY = free(resume.gotY, after.ySol ? after.lamports - RENT_RESERVE : after.y);
    if ((side === "token" ? gotX : gotY) <= 0n) throw new Error(`${side === "token" ? "Token" : "SOL"} hasil withdraw sudah tidak ada di wallet`);
    const plan = {
      side, amountRaw: BigInt(resume.amountRaw), target: resume.target,
      keep: resume.keep.map((k) => ({ lower: k.lower, upper: k.upper, liquidity: BigInt(k.liquidity) })),
    };
    let res = null;
    for (let attempt = 1; ; attempt++) {
      try {
        res = await flipProStep2({ conn, wallet, me, pool_address, position_address, plan, side, strategy, gotX, gotY, after, addTxs, attempt });
        break;
      } catch (e) {
        if (addTxs.length || attempt >= FLIP_PRO_ATTEMPTS || !isRetryableFlipAdd(e)) throw e;
        log("flip_pro", `readd retry ${attempt}/${FLIP_PRO_ATTEMPTS - 1}`);
        await sleep(300);
      }
    }
    log("flip_pro", `readd ${side} ${strategy} ticks ${res.lo}..${res.hi} (${res.stratRanges.length} ranges, keep ${res.keep.length}): ${addTxs.join(", ")}`);
    const flipped = side === "token" ? gotX : gotY;
    const haveBefore = side === "token" ? after.x : after.ySol ? after.lamports - RENT_RESERVE - 10_000_000n : after.y;
    await topUpProLeftover({ conn, wallet, me, pool_address, position_address, side, strategy, res, addTxs, baseline: haveBefore - flipped, amount: res.amount });
    return {
      success: true, kind: "pro", readd: true, plan: { kind: "pro", binIds: [] },
      activeBin: Math.floor(res.fresh.cur / res.sp), activeTick: res.fresh.cur,
      range: [res.lo, res.hi], amountRaw: res.amount, ranges: res.stratRanges.length, remove_txs: [], add_txs: addTxs,
    };
  } catch (e) {
    log("flip_pro_error", `readd: ${e.message}`);
    return { success: false, error: e.message, partial: addTxs.length === 0, resume, remove_txs: [], add_txs: addTxs, position_missing: isPositionMissing(e.message) };
  }
}

// ─── Deploy (new position, single-sided SOL below price) ─────────

/**
 * Tick range of a single-sided SOL deploy, like the classic bot: liquidity only below
 * the active column. `downside_pct` or `columns` (bins_below as tick columns) sets the floor.
 * Upper bound = floor(current tick) (exclusive), so nothing sits at or above price.
 */
export function proDeployRange({ cur, spacing, downside_pct, columns }) {
  const top = floorTo(cur, spacing);
  let n;
  if (columns != null) n = Math.max(1, Math.round(Number(columns)));
  else {
    const p = Number(downside_pct) / 100;
    if (!(p > 0) || p >= 1) throw new Error("downside_pct harus 0-100");
    // ticks for the % drop: 1.0001^-t = 1 - p
    n = Math.max(1, Math.ceil(-Math.log(1 - p) / Math.log(1.0001) / spacing));
  }
  return { lower: top - n * spacing, upper: top, columns: n };
}

/** % below price covered by `columns` tick columns of `spacing`. */
export const proPctForColumns = (columns, spacing) => (1 - 1.0001 ** -(Number(columns) * Number(spacing))) * 100;

const STRATEGY_TYPES = { spot: "Spot", curve: "Curve", bid_ask: "BidAsk", wave: "Wave" };


// ─── Meteora web strategy layers (ported 1:1 from app.meteora.ag, module 81508 + 62897) ─────
// pool = { tickCurrentId, tickSpacing, sqrtPrice }; sqrtAt(tick) -> sqrt price (BN or number).
const leq = (a, b) => (typeof a === "number" ? a <= b : a.lte(b));
const tickFloor = (p) => Math.floor(p.tickCurrentId / p.tickSpacing) * p.tickSpacing; // r()
/** o(): first usable tick for X above price. */
const tickAboveX = (p, sqrtAt) => { const t = tickFloor(p); return leq(p.sqrtPrice, sqrtAt(t)) ? t : t + p.tickSpacing; };
/** s(): top usable tick for Y below price. */
const tickBelowY = (p, sqrtAt) => { const t = tickFloor(p), n = t + p.tickSpacing; return leq(sqrtAt(n), p.sqrtPrice) ? n : t; };

function meteoraCurve(p, min, max, n = 8) {
  const sp = p.tickSpacing, s = min / sp, c = max / sp, r = p.tickCurrentId;
  let i, l;
  if (r < min) i = l = s; else if (r >= max) i = l = c; else { i = Math.floor(r / sp); l = i + 1; }
  const h = i - s, d = c - l, m = Math.min(n, Math.max(h, d, 1));
  return Array.from({ length: m }, (_, k) => {
    const nn = m - k;
    return { tickLowerId: (i - Math.ceil((h * nn) / m)) * sp, tickUpperId: (l + Math.ceil((d * nn) / m)) * sp, weight: 1 };
  });
}

function meteoraBidAsk(p, min, max, sqrtAt, n = 8) {
  const sp = p.tickSpacing, clamp = (x) => Math.min(Math.max(x, min), max);
  const r = min / sp, c = max / sp, h = clamp(tickBelowY(p, sqrtAt)) / sp, d = clamp(tickAboveX(p, sqrtAt)) / sp;
  const m = h - r, u = c - d, pp = Math.min(n, m), f = Math.min(n, u), v = Math.floor(m / pp), g = Math.floor(u / f);
  const out = [{ tickLowerId: min, tickUpperId: max }];
  for (let e = 1; e < pp; e++) out.push({ tickLowerId: min, tickUpperId: (h - v * e) * sp });
  for (let e = 1; e < f; e++) out.push({ tickLowerId: (d + g * e) * sp, tickUpperId: max });
  return out.map((x) => ({ ...x, weight: 1 }));
}

const WAVE_HEIGHTS = [8, 8, 7, 7, 6, 6, 5, 5, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8];
const WAVE_SEG = 16;
const bgcd = (a, b) => (b === 0n ? a : bgcd(b, a % b));
const igcd = (a, b) => (b === 0 ? a : igcd(b, a % b));
/** CD(): n+1 evenly spaced edge ticks between lower and upper. */
const edgeTicks = (lo, hi, n, sp) => { const cols = (hi - lo) / sp; return Array.from({ length: n + 1 }, (_, a) => lo + Math.floor((cols * a) / n) * sp); };
/** hd(): merge repeated edges (range narrower than 16 columns), averaging their heights. */
function mergeEdges(edges, heights) {
  if (edges[0] === undefined) return { edgeTicks: [], heights: [] };
  const groups = [];
  let acc = { sum: 0n, count: 0 };
  heights.forEach((h, n) => {
    acc = { sum: acc.sum + h, count: acc.count + 1 };
    if (edges[n + 1] > edges[n]) { groups.push({ upper: edges[n + 1], ...acc }); acc = { sum: 0n, count: 0 }; }
  });
  const last = groups[groups.length - 1];
  if (acc.count > 0 && last) { last.sum += acc.sum; last.count += acc.count; }
  const lcm = BigInt(groups.reduce((x, g) => (x / igcd(x, g.count)) * g.count, 1));
  return { edgeTicks: [edges[0], ...groups.map((g) => g.upper)], heights: groups.map((g) => (g.sum * lcm) / BigInt(g.count)) };
}
/** o(): decompose a height profile into stacked ranges, "newest" or "oldest" first. */
function stackHeights(hs, order) {
  const out = [], open = [];
  let prev = 0n;
  for (let r = 0; r <= hs.length; r++) {
    const h = hs[r] ?? 0n;
    if (h > prev) open.push({ lo: r, weight: h - prev });
    let drop = prev - h;
    while (drop > 0n) {
      const idx = order === "newest" ? open.length - 1 : 0, top = open[idx], a = top.weight < drop ? top.weight : drop;
      out.push({ lo: top.lo, hi: r, weight: a });
      top.weight -= a; drop -= a;
      if (top.weight === 0n) open.splice(idx, 1);
    }
    prev = h;
  }
  return out;
}
function meteoraWave(p, min, max, sqrtAt, side) {
  const scaled = WAVE_HEIGHTS.map((h) => BigInt(Math.max(0, Math.round(1e6 * h))));
  const lowH = scaled.slice(0, WAVE_SEG), highH = scaled.slice(WAVE_SEG);
  const mid = side === "x" ? min : side === "y" ? max : Math.min(Math.max(tickBelowY(p, sqrtAt), min), max);
  const segs = [{ lower: min, upper: mid, heights: lowH }, { lower: mid, upper: max, heights: highH }].filter((x) => x.lower < x.upper);
  const edges = segs.flatMap((x, n) => edgeTicks(x.lower, x.upper, WAVE_SEG, p.tickSpacing).slice(n !== 0 ? 1 : 0));
  const g = mergeEdges(edges, segs.flatMap((x) => x.heights));
  const a = stackHeights(g.heights, "newest"), b = stackHeights(g.heights, "oldest");
  const layers = b.length < a.length ? b : a;
  const div = layers.reduce((x, l) => bgcd(x, l.weight), 0n);
  return layers.map((l) => ({ tickLowerId: g.edgeTicks[l.lo], tickUpperId: g.edgeTicks[l.hi], weight: Number(l.weight / div) }));
}

/**
 * Pro ranges exactly like Meteora web for a deposit of only SOL (Y) below price.
 * Spot = 1 range; Curve / Bid-Ask = up to 8 stacked ranges with equal liquidity; Wave = height
 * profile [8,8,7,7,6,6,5,5,4…] decomposed into weighted ranges.
 */
/** Built-in Pro shapes plus custom mixes ("xs30b70"). */
export function isProStrategy(k) {
  return ["spot", "curve", "bid_ask", "wave"].includes(k) || !!parseShape(k);
}

/**
 * Custom drawn shape (Meteora web editor), one side: box heights near price -> far edge. Every tick column of
 * the range gets the height of the box covering it, then the SDK's Custom builder turns the
 * column weights into position ranges (Horizontal layout = stacked layers, few slots), capped to
 * the position's range limit. Columns with height 0 are left empty, like an empty box on web.
 */
export function shapeLayers({ heights, pool, lower, upper, side = "y", maxRanges = 20, sdk }) {
  const sp = pool.tickSpacing;
  const n = Math.round((upper - lower) / sp);
  if (!(n >= 1)) throw new Error("Range terlalu sempit");
  const weights = [];
  for (let k = 0; k < n; k++) {
    const tick = lower + k * sp;
    const d = side === "x" ? k : n - 1 - k; // distance from the price, in columns
    const w = heights[cellFor(d, n)];
    if (w > 0) weights.push({ tickId: tick, weight: w });
  }
  if (!weights.length) throw new Error("Shape kosong");
  const shape = sdk.buildLiquidityShape({
    strategy: sdk.StrategyType.Custom, minTickId: lower, maxTickId: upper - sp, tickSpacing: sp,
    currentTickId: pool.tickCurrentId, weights, layout: sdk.LiquidityLayout.Horizontal, maxRanges,
  });
  return shape.ranges.map((r) => ({ tickLowerId: r.tickLowerId, tickUpperId: r.tickUpperId, weight: r.weight }));
}

export function meteoraProLayers({ strategy, pool, lower, upper, sqrtAt, side = "y" }) {
  if (!(upper > lower)) throw new Error("Range terlalu sempit");
  switch (strategy) {
    case "spot": return [{ tickLowerId: lower, tickUpperId: upper, weight: 1 }];
    case "curve": return meteoraCurve(pool, lower, upper);
    case "bid_ask": return meteoraBidAsk(pool, lower, upper, sqrtAt);
    case "wave": return meteoraWave(pool, lower, upper, sqrtAt, side);
    default: {
      const shape = parseShape(strategy);
      // SOL deposits sit below price (side "y"), token deposits above (side "x"): each has its own drawing.
      if (shape && _sdk) return shapeLayers({ heights: side === "x" ? shape.token : shape.sol, pool, lower, upper, side, sdk: _sdk });
      throw new Error(`Strategy tidak valid: ${strategy}`);
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PRO_PROGRAM = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";

/** True when a tx failed only because the RPC has not seen a just-created account yet. */
export function isNotVisibleYet(e) {
  const t = `${e?.message || ""} ${(e?.logs || e?.transactionLogs || []).join(" ")}`;
  return /AccountOwnedByWrongProgram|0xbbf|AccountNotInitialized|0xbc4|Minimum context slot|-32016/.test(t);
}

/** Poll until `pubkey` reads as a Pro-owned account (every call may hit another rotated RPC). */
export async function waitForProAccount(conn, pubkey, { tries = 3, timeoutMs = 20000, delayMs = 700 } = {}) {
  const end = Date.now() + timeoutMs;
  let ok = 0;
  while (Date.now() < end) {
    const info = await conn.getAccountInfo(pubkey, "confirmed").catch(() => null);
    // must be seen on several consecutive reads so every rotated RPC has caught up
    ok = info?.owner?.toBase58() === PRO_PROGRAM ? ok + 1 : 0;
    if (ok >= tries) return true;
    await sleep(delayMs);
  }
  return false;
}

/** True when the add was rejected because the price moved into the range after the quote (ExceededSlippage 6019). */
export function isPriceMoved(e) {
  const t = `${e?.message || ""} ${(e?.logs || e?.transactionLogs || []).join(" ")}`;
  return /ExceededSlippage|0x1783|"Custom":6019\b/.test(t);
}

export const DEPLOY_ATTEMPTS = 3;

/**
 * Retry `once()` with a fresh quote while the price keeps moving into the range.
 * `once` throws with `positionLeftOpen` when a position stayed on-chain; that is never retried.
 */
/** Preflight rejected an unknown/expired blockhash: nothing was sent, safe to rebuild. */
export function isStaleBlockhash(e) {
  return /Blockhash not found|BlockhashNotFound/i.test(`${e?.message || ""}`) && /Simulation failed|simulation failed/.test(`${e?.message || ""}`);
}

export async function retryOnPriceMove(once, { attempts = DEPLOY_ATTEMPTS, delayMs = 400, onRetry = () => {} } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await once(attempt);
    } catch (e) {
      if (attempt >= attempts || !(isPriceMoved(e) || isStaleBlockhash(e)) || e.positionLeftOpen) throw e;
      onRetry(attempt, e);
      await sleep(delayMs);
    }
  }
}

/**
 * Open a new Pro position on `pool_address` and add `amount_sol` SOL below price with
 * `strategy`. Range: `downside_pct`, or `bins_below` = tick columns. Returns the classic
 * deploy result shape (position, txs, bin_range, price_range).
 *
 * Open + add go out as ONE transaction (like Meteora web) built from the newest pool state:
 * either the position opens with the SOL in it, or nothing lands. If the price drops into
 * the range between quote and send (ExceededSlippage), it re-quotes and tries again.
 * Only when one transaction is too big does it fall back to open, then add.
 */
export async function deployPositionPro({ pool_address, amount_sol, strategy, downside_pct, bins_below, pool_name, conn: given, side = "y", amount_raw, ticks }) {
  if (!isProStrategy(strategy)) return { success: false, error: `Strategy tidak valid: ${strategy}` };
  // Reposition passes its own connection (slot floor of the close), the side ("x" = token
  // above price), the raw amount that came out and a tick range builder.
  const raw = amount_raw != null ? BigInt(amount_raw) : null;
  const amount = Number(amount_sol);
  if (raw == null && !(amount > 0)) return { success: false, error: "Amount SOL harus > 0" };
  if (raw != null && raw <= 0n) return { success: false, error: "Amount harus > 0" };
  const conn = given || getPinnedConnection(); // one RPC for the whole operation
  const lamports = raw ?? BigInt(Math.floor(amount * 1e9));
  const ax = side === "x" ? lamports : 0n;
  const ay = side === "x" ? 0n : lamports;
  const sigs = [];
  try {
    const s = await proSdk();
    const c = await proClient(conn);
    const poolPk = new PublicKey(pool_address);
    const first = await c.state.fetchPool(poolPk);
    // Deploy from the panel spends SOL, so it needs a SOL quote. Reposition passes a raw amount
    // of whatever came out of the old position, so any quote (USDC, ...) is fine there.
    if (raw == null && first.tokenYMint.toBase58() !== SOL_MINT) throw new Error("Deploy Pro cuma untuk pool XXX-SOL (SOL di sisi quote)");
    const tokenXProgram = s.getTokenProgram(first.tokenXFlag);
    const tokenYProgram = s.getTokenProgram(first.tokenYFlag);
    const [mintX, mintY] = await Promise.all([mintInfo(conn, first.tokenXMint, tokenXProgram), mintInfo(conn, first.tokenYMint, tokenYProgram)]);
    const epoch = BigInt((await conn.getEpochInfo("confirmed")).epoch);
    const sqrtAt = (t) => s.getSqrtPriceFromTickId(t);

    // Range, Meteora layers and liquidity multiplier from one pool snapshot.
    const quote = (pool) => {
      const sp = pool.tickSpacing;
      const r = ticks ? ticks(pool) : proDeployRange({ cur: pool.tickCurrentId, spacing: sp, downside_pct, columns: bins_below });
      const ranges = meteoraProLayers({ strategy, pool: { tickCurrentId: pool.tickCurrentId, tickSpacing: sp, sqrtPrice: pool.sqrtPrice }, lower: r.lower, upper: r.upper, sqrtAt, side });
      if (ranges.length > MAX_SLOTS) throw new Error(`Butuh ${ranges.length} range, maks ${MAX_SLOTS}: persempit range`);
      const multiplier = s.multiplierFromAmounts({
        ranges, tickSpacing: sp, currentTickId: pool.tickCurrentId, currentSqrtPrice: pool.sqrtPrice,
        amountX: bn(ax), amountY: bn(ay), mintX, mintY, epoch,
      });
      if (multiplier.isZero()) throw new Error("Jumlah terlalu kecil untuk strategi ini");
      return { pool, sp, r, ranges, multiplier };
    };
    const summaryOf = (q) => ({
      pool: pool_address, pool_name, strategy, amount_sol: amount,
      ticks: [q.r.lower, q.r.upper], columns: q.r.columns ?? (q.r.upper - q.r.lower) / q.sp, ranges: q.ranges.length, spacing: q.sp,
      downside_pct: proPctForColumns(q.r.columns ?? (q.r.upper - q.r.lower) / q.sp, q.sp),
    });
    if (process.env.DRY_RUN === "true") return { success: true, dry_run: true, would_deploy: summaryOf(quote(first)), message: "DRY RUN — no transaction sent" };

    const wallet = getActiveKeypair();
    const me = wallet.publicKey;
    const { Keypair } = await import("@solana/web3.js");

    const once = async (attempt) => {
      const q = quote(attempt === 1 ? first : await c.state.fetchPool(poolPk));
      const nft = Keypair.generate();
      const tickRanges = q.ranges.map((x) => range(x.tickLowerId, x.tickUpperId));
      const st = { poolPk, nftMint: nft.publicKey, pool: q.pool, tokenXProgram, tokenYProgram };
      const byWeight = s.encodeAddLiquidityByWeight({ ranges: q.ranges, maxAmountX: bn(ax), maxAmountY: bn(ay), multiplier: q.multiplier });
      byWeight.expectedLayoutVersion = null;
      const open = await c.position.openPosition({ pool: poolPk, owner: me, payer: me, nftMint: nft.publicKey, tickRanges });
      Object.assign(open, { client: c, poolPk, tickRanges });
      const addTx = () => c.position.addLiquidityByWeight({ ...baseAccounts(st, me, tickRanges), parameters: byWeight }).then((x) => x.tx);
      const merged = mergeInstructions([open.tx, await addTx()], me);
      if (txSize(merged, me) <= TX_LIMIT) {
        const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: CU_LIMIT }), ...merged);
        try {
          sigs.push(await sendAndConfirmTransaction(conn, tx, [wallet, nft], { commitment: "confirmed" }));
        } catch (e) {
          // Preflight rejection = nothing was sent. Anything else (confirm timeout, expired
          // blockhash) may have landed: never retry, tell bos to check Positions.
          if (!isPreflightReject(e) && !isLandedFailure(e)) markUncertain(e, open.position);
          throw e;
        }
        log("deploy_pro", `open+add ${open.position.toBase58()} ticks ${q.r.lower}..${q.r.upper} (${tickRanges.length} ranges) ${strategy} ${amount} SOL, 1 tx: ${sigs[0]}`);
      } else {
        await openThenAdd({ conn, wallet, nft, open, addTx, q, pool_address, sigs });
      }
      return { q, position: open.position, nft };
    };

    const { q, position, nft } = await retryOnPriceMove(once, {
      onRetry: (attempt, e) => log("deploy_pro", isStaleBlockhash(e)
        ? `blockhash belum dikenal node RPC (attempt ${attempt}), kirim ulang`
        : `harga masuk range sebelum tx landing (attempt ${attempt}), quote ulang`),
    });
    const dec = mintX.decimals - mintY.decimals;
    const price = (t) => 1.0001 ** t * 10 ** dec;
    return {
      success: true, kind: "pro", position: position.toBase58(), nft_mint: nft.publicKey.toBase58(),
      pool: pool_address, pool_name, txs: sigs, ...summaryOf(q),
      bin_range: { min: Math.floor(q.r.lower / q.sp), max: Math.floor(q.r.upper / q.sp) - 1, active: Math.floor(q.pool.tickCurrentId / q.sp) },
      price_range: { min: price(q.r.lower), max: price(q.r.upper) },
    };
  } catch (e) {
    log("deploy_pro_error", e.message);
    const error = isPriceMoved(e) && !e.positionLeftOpen
      ? `Harga lagi gerak cepat masuk range, ${DEPLOY_ATTEMPTS}x quote ulang tetap kalah cepat. Tidak ada posisi yang terbuka, ${side === "x" ? "token" : "SOL"} tetap di wallet. Coba lagi, atau pakai range yang mulai lebih jauh dari harga.`
      : e.message;
    return { success: false, error, txs: sigs, partial: !!e.positionLeftOpen };
  }
}

/**
 * Fallback when open + add do not fit one transaction: open the NFT, wait until the RPC
 * sees it, then add. A failed add closes the empty position right away (rent back), so
 * a failed deploy never leaves a 0-SOL position; if that close fails too the error is
 * marked `positionLeftOpen` and not retried.
 */
async function openThenAdd({ conn, wallet, nft, open, addTx, q, pool_address, sigs }) {
  const openTx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: CU_LIMIT }), ...open.tx.instructions);
  try {
    sigs.push(await sendAndConfirmTransaction(conn, openTx, [wallet, nft], { commitment: "confirmed" }));
  } catch (e) {
    if (!isPreflightReject(e) && !isLandedFailure(e)) markUncertain(e, open.position);
    throw e;
  }
  const openSig = sigs.at(-1);
  const positionAddr = open.position.toBase58();
  const openSlot = (await conn.getSignatureStatus(openSig).catch(() => null))?.value?.slot ?? 0;
  log("deploy_pro", `open ${positionAddr} ticks ${q.r.lower}..${q.r.upper} (${q.ranges.length} ranges): ${openSig}`);
  try {
    await waitForProAccount(conn, open.position);
    for (let attempt = 1; ; attempt++) {
      try {
        await runSteps(conn, wallet, [addTx], sigs, openSlot);
        break;
      } catch (e) {
        if (attempt >= 6 || !isNotVisibleYet(e)) throw e;
        log("deploy_pro", `position not visible on RPC yet, retry ${attempt}`);
        await sleep(1500);
        await waitForProAccount(conn, open.position);
      }
    }
    log("deploy_pro", `add: ${sigs.at(-1)}`);
  } catch (e) {
    // A confirm timeout can hide an add that DID land. So cleanup never withdraws: it sends only
    // the program's close_position, which the program itself rejects when the position holds
    // liquidity (PositionIsNotEmpty 6033). Empty -> rent back; not empty -> left for Positions.
    const close = () => closeIfEmptyPro({ conn, wallet, c: open.client, poolPk: open.poolPk, nftMint: nft.publicKey, tickRanges: open.tickRanges });
    const closed = await closeEmptyPro({ conn, position: open.position, pool_address, openSlot, close });
    if (closed) {
      sigs.length = 0; // nothing of this attempt is left on-chain
      e.message = `${e.message}\nPosisi kosong sudah ditutup otomatis, sewa balik ke wallet.`;
    } else {
      e.positionLeftOpen = true;
    }
    throw e;
  }
}

/**
 * Close the just-opened, still empty position on the SAME RPC that saw the open, and report
 * true only when a close tx landed and the account reads as gone. "Already closed" without a
 * close tx (an RPC that has not seen the open yet) is not proof: it returns false so the caller
 * reports the position as possibly open instead of claiming the rent came back.
 */
/** True when the RPC rejected the tx in preflight simulation, i.e. it never reached the chain. */
export function isPreflightReject(e) {
  return /Simulation failed|simulation failed/.test(e?.message || "");
}

/**
 * The tx landed and the chain rejected it ("Transaction X resulted in an error. Status:
 * {InstructionError}"). A Solana tx is all-or-nothing, so nothing of it stayed on-chain except
 * the fee: it is as safe to re-quote as a preflight reject, never "maybe opened".
 */
export function isLandedFailure(e) {
  const t = e?.message || "";
  return /resulted in an error/.test(t) && /InstructionError/.test(t);
}

/** The tx may have landed: flag it so it is never retried and bos is told to check Positions. */
function markUncertain(e, position) {
  e.positionLeftOpen = true;
  e.message = `${e.message}\nStatus transaksi belum pasti, posisi ${position.toBase58()} mungkin sudah terbuka. Cek 📊 Positions sebelum deploy ulang.`;
  log("deploy_pro_error", `status belum pasti untuk posisi ${position.toBase58().slice(0, 8)}`);
}

/**
 * Bare close_position (no withdraw, no claim). The program rejects it with PositionIsNotEmpty
 * when any liquidity is in the position, so it can only ever close an empty one.
 */
export async function closeIfEmptyPro({ conn, wallet, c, poolPk, nftMint, tickRanges }) {
  const me = wallet.publicKey;
  const { tx } = await c.position.closePosition({ pool: poolPk, owner: me, nftMint, rentReceiver: me, tickRanges });
  const sig = await sendIxs(conn, wallet, tx.instructions);
  return { success: true, close_txs: [sig] };
}

export async function closeEmptyPro({ conn, position, pool_address, openSlot = 0, close = closePositionPro, delayMs = 700 }) {
  const addr = position.toBase58();
  try {
    if (openSlot) await waitForProAccount(conn, position, { tries: 1, timeoutMs: 8000 });
    const r = await close({ position_address: addr, pool_address, conn });
    if (!r.success || !(r.close_txs?.length)) {
      log("deploy_pro_error", `posisi kosong ${addr.slice(0, 8)} belum pasti tertutup: ${r.error || "tidak ada tx close"}`);
      return false;
    }
    for (let i = 0; i < 5; i++) {
      const info = await conn.getAccountInfo(position, "confirmed").catch(() => undefined);
      if (info === null) {
        log("deploy_pro_error", `posisi kosong ${addr.slice(0, 8)} langsung ditutup: ${r.close_txs.join(", ")}`);
        return true;
      }
      await sleep(delayMs);
    }
    log("deploy_pro_error", `posisi kosong ${addr.slice(0, 8)}: tx close ${r.close_txs.join(", ")} landed tapi account masih terbaca`);
    return false;
  } catch (ce) {
    log("deploy_pro_error", `posisi kosong ${addr.slice(0, 8)} gagal ditutup: ${ce.message}`);
    return false;
  }
}

/** Claim every pending fee of a Pro position. */
export async function claimFeesPro({ position_address, pool_address }) {
  if (process.env.DRY_RUN === "true") return { dry_run: true, would_claim: position_address, message: "DRY RUN — no transaction sent" };
  try {
    const conn = getPinnedConnection(); // one RPC for the whole operation
    const wallet = getActiveKeypair();
    const st = await readState(pool_address, position_address, conn);
    const fees = await st.c.position.getClaimableFees({ pool: st.poolPk, nftMint: st.nftMint });
    if (fees.feeX.isZero() && fees.feeY.isZero()) return { success: false, error: "No fees to claim" };
    const sigs = [];
    await runSteps(conn, wallet, [
      () => st.c.position.claimFee({ ...baseAccounts(st, wallet.publicKey, fees.tickRanges), bitmap: fees.bitmap }).then((r) => r.tx),
    ], sigs);
    log("claim_pro", `SUCCESS txs: ${sigs.join(", ")}`);
    return { success: true, position: position_address, txs: sigs, base_mint: st.pool.tokenXMint.toBase58() };
  } catch (e) {
    log("claim_pro_error", e.message);
    return { success: false, error: e.message };
  }
}

/**
 * Withdraw everything, claim fees and rewards, close the position (burns the NFT, returns rent).
 * `conn`: reuse the caller's pinned RPC (deploy cleanup must read on the node that saw the open).
 */
export async function closePositionPro({ position_address, pool_address, conn: given }) {
  if (process.env.DRY_RUN === "true") return { dry_run: true, would_close: position_address, message: "DRY RUN — no transaction sent" };
  const sigs = [];
  try {
    const conn = given || getPinnedConnection(); // one RPC for the whole operation
    const wallet = getActiveKeypair();
    const me = wallet.publicKey;
    let st;
    try {
      st = await readState(pool_address, position_address, conn);
    } catch (e) {
      if (isPositionMissing(e.message)) {
        return { success: true, already_closed: true, position: position_address, pool: pool_address, claim_txs: [], close_txs: [], txs: [] };
      }
      throw e;
    }
    if (st.slots.some((x) => x.locked > 0n)) throw new Error("Posisi punya likuiditas terkunci; tidak bisa ditutup.");
    const funded = st.slots.filter((x) => x.unlocked > 0n);
    const allRanges = st.slots.map((x) => range(x.lower, x.upper));
    const allBitmap = st.s.liquidityBitmap(st.slots.map((x) => x.index));
    const steps = [];
    if (funded.length) {
      steps.push(() => st.c.position.removeLiquidityByBps({
        ...baseAccounts(st, me, funded.map((x) => range(x.lower, x.upper))),
        parameters: { minAmountX: new BN(0), minAmountY: new BN(0), expectedLayoutVersion: null, bps: 10_000, bitmap: st.s.liquidityBitmap(funded.map((x) => x.index)) },
      }).then((r) => r.tx));
    }
    steps.push(() => st.c.position.claimFee({ ...baseAccounts(st, me, allRanges), bitmap: allBitmap }).then((r) => r.tx));
    if (st.withReward) {
      const { extensions } = await st.c.state.fetchPoolWithExtensions(st.poolPk);
      (extensions.rewards || []).forEach((rw, rewardIndex) => {
        if (rw.mint.equals(PublicKey.default)) return;
        steps.push(() => st.c.reward.claimReward({
          pool: st.poolPk, nftMint: st.nftMint, owner: me, signer: me, rewardMint: rw.mint,
          rewardIndex, bitmap: allBitmap, tickRanges: allRanges,
        }).then((r) => r.tx));
      });
    }
    steps.push(() => st.c.position.closePosition({ pool: st.poolPk, owner: me, nftMint: st.nftMint, rentReceiver: me, tickRanges: allRanges }).then((r) => r.tx));
    await runSteps(conn, wallet, steps, sigs);
    log("close_pro", `SUCCESS txs: ${sigs.join(", ")}`);
    return { success: true, position: position_address, pool: pool_address, claim_txs: [], close_txs: sigs, txs: sigs, base_mint: st.pool.tokenXMint.toBase58() };
  } catch (e) {
    log("close_pro_error", e.message);
    return { success: false, error: e.message, close_txs: sigs };
  }
}

// ─── Positions (detection + value + PnL) ────────────────────────

// Deposit history from the Meteora Pro API, cached per wallet+pool. The API is usually ~60 ms
// but sometimes hangs until the timeout; with a cached answer the Positions screen waits at
// most PRO_API_FAST_MS and the slow request still refreshes the cache in the background.
const PRO_API_TIMEOUT_MS = 8000;
// Normal answer ~60 ms. With a cached answer wait 800 ms; without one (first open after a
// restart / a new pool) wait at most 2.5 s, then show the screen and let the slow answer
// fill the cache for the next refresh (real hangs: GNsCb4jD 4x on 2026-12-30, 8 s each).
const PRO_API_FAST_MS = 800;
const PRO_API_FIRST_MS = 2500;
const _proDeposits = new Map(); // `${wallet}:${pool}` -> byPosition

async function fetchProDeposits(wallet, pool) {
  const res = await fetch(`${PRO_API}/wallets/${wallet}/positions/pools/${pool}?status=open&page_size=50`, { signal: AbortSignal.timeout(PRO_API_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  return Object.fromEntries((body.data || []).map((p) => [p.position_address, p]));
}

export async function proDeposits(wallet, pool, { fetcher = fetchProDeposits, fastMs = PRO_API_FAST_MS, firstMs = PRO_API_FIRST_MS } = {}) {
  const key = `${wallet}:${pool}`;
  const live = fetcher(wallet, pool).then((d) => { _proDeposits.set(key, d); return d; });
  live.catch((e) => log("pnl_pro_api", `${pool.slice(0, 8)}: ${e.message}`));
  const cached = _proDeposits.get(key);
  if (!cached) {
    const late = new Promise((r) => setTimeout(() => r(null), firstMs));
    return (await Promise.race([live.catch(() => ({})), late])) ?? {};
  }
  const slow = new Promise((r) => setTimeout(() => r(null), fastMs));
  const first = await Promise.race([live.catch(() => null), slow]);
  return first ?? cached;
}

/** Every open DLMM Pro position of `wallet`, in the same shape as computePositions(). */
export async function computeProPositions(walletAddress, { prices: getPrices, symbolOf = () => null, solMode = false } = {}) {
  const s = await proSdk();
  const conn = getConnection();
  const c = await proClient(conn);
  const owner = new PublicKey(walletAddress);
  const inv = await conn.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_2022 }, "confirmed");
  const mints = inv.value
    .map((a) => a.account.data.parsed?.info)
    .filter((i) => i?.tokenAmount?.amount === "1" && i.tokenAmount.decimals === 0)
    .map((i) => new PublicKey(i.mint));
  if (!mints.length) return [];
  const pdas = mints.map((m) => s.derivePosition(m));
  const infos = await conn.getMultipleAccountsInfo(pdas, "confirmed");
  const owned = [];
  infos.forEach((info, i) => {
    if (info && info.owner.toBase58() === PRO_PROGRAM_ID) owned.push({ pda: pdas[i], mint: mints[i], data: info.data });
  });
  if (!owned.length) return [];

  const coder = c.program.coder.accounts;
  const arrays = owned.map((o) => ({ ...o, arr: coder.decode("positionArray", o.data) }));
  const poolKeys = [...new Set(arrays.map((a) => a.arr.pool.toBase58()))];
  const poolInfos = await conn.getMultipleAccountsInfo(poolKeys.map((k) => new PublicKey(k)), "confirmed");
  const pools = new Map();
  for (let i = 0; i < poolKeys.length; i++) {
    if (!poolInfos[i]) continue;
    const pool = coder.decode("pool", poolInfos[i].data);
    const tokenXProgram = s.getTokenProgram(pool.tokenXFlag);
    const mintX = await mintInfo(conn, pool.tokenXMint, tokenXProgram);
    const mintY = await mintInfo(conn, pool.tokenYMint, s.getTokenProgram(pool.tokenYFlag));
    pools.set(poolKeys[i], { pool, mintX, mintY, withReward: s.isSupportExtension(pool.extensions, 0) });
  }

  const xMints = [...new Set([...pools.values()].map((p) => p.pool.tokenXMint.toBase58()))];
  const prices = getPrices ? await getPrices([SOL_MINT, ...xMints]) : {};
  const solUsd = prices[SOL_MINT] ?? null;
  const deposits = {};
  await Promise.all(poolKeys.map(async (k) => { deposits[k] = await proDeposits(walletAddress, k); }));

  const out = [];
  for (const a of arrays) {
    const poolKey = a.arr.pool.toBase58();
    const P = pools.get(poolKey);
    if (!P) continue;
    const slots = s.decodePositionsFromData(a.data, P.withReward);
    const funded = slots.filter((x) => big(x.unlockedLiquidity) + big(x.permanentLockedLiquidity) + big(x.vestingLiquidity) > 0n);
    if (!funded.length) continue;
    const st = { s, cur: P.pool.tickCurrentId, sqrt: P.pool.sqrtPrice };
    let xRaw = 0n, yRaw = 0n;
    for (const x of funded) {
      const amt = amountsOf(st, x.tickLowerId, x.tickUpperId, big(x.unlockedLiquidity) + big(x.permanentLockedLiquidity) + big(x.vestingLiquidity));
      xRaw += amt.x;
      yRaw += amt.y;
    }
    let feeX = slots.reduce((t, x) => t + big(x.feePendingX), 0n);
    let feeY = slots.reduce((t, x) => t + big(x.feePendingY), 0n);
    try {
      const f = await c.position.getClaimableFees({ pool: a.arr.pool, nftMint: a.mint });
      feeX = big(f.feeX);
      feeY = big(f.feeY);
    } catch (e) {
      log("pnl_pro_warn", `${a.pda.toBase58().slice(0, 8)} fees: ${e.message}`);
    }
    const decX = P.mintX.decimals, decY = P.mintY.decimals;
    const baseMint = P.pool.tokenXMint.toBase58();
    const priceX = prices[baseMint] ?? 0;
    const xH = Number(xRaw) / 10 ** decX, yH = Number(yRaw) / 10 ** decY;
    const fxH = Number(feeX) / 10 ** decX, fyH = Number(feeY) / 10 ** decY;
    const valueUsd = xH * priceX + yH * (solUsd ?? 0);
    const valueSol = solUsd ? valueUsd / solUsd : yH;
    const feeUsd = fxH * priceX + fyH * (solUsd ?? 0);
    const feeSol = solUsd ? feeUsd / solUsd : fyH;
    const d = deposits[poolKey]?.[a.pda.toBase58()];
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const depUsd = num(d?.all_time_deposits?.total?.usd), depSol = num(d?.all_time_deposits?.total?.sol);
    const wdUsd = num(d?.all_time_withdrawals?.total?.usd), wdSol = num(d?.all_time_withdrawals?.total?.sol);
    const clUsd = num(d?.all_time_fees?.total?.usd), clSol = num(d?.all_time_fees?.total?.sol);
    const pnlUsd = depUsd > 0 ? valueUsd + wdUsd + feeUsd + clUsd - depUsd : 0;
    const pnlSol = depSol > 0 ? valueSol + wdSol + feeSol + clSol - depSol : 0;
    const pctUsd = depUsd > 0 ? (pnlUsd / depUsd) * 100 : 0;
    const pctSol = depSol > 0 ? (pnlSol / depSol) * 100 : 0;
    const lower = Math.min(...funded.map((x) => x.tickLowerId));
    const upper = Math.max(...funded.map((x) => x.tickUpperId));
    const cur = P.pool.tickCurrentId;
    const sp = P.pool.tickSpacing;
    const col = floorTo(cur, sp); // active column [col, col + sp)
    // Bins shown like classic DLMM (1% bin step) so ticks read like bins: -69888 → -703.
    const toBin = (t) => Math.floor(t * TICK_TO_BIN);
    const merged = new Map();
    for (const x of funded) {
      const k = `${x.tickLowerId}:${x.tickUpperId}`;
      const l = big(x.unlockedLiquidity) + big(x.permanentLockedLiquidity) + big(x.vestingLiquidity);
      merged.set(k, { lower: x.tickLowerId, upper: x.tickUpperId, liquidity: (merged.get(k)?.liquidity ?? 0n) + l });
    }
    const sym = symbolOf(baseMint);
    const r = (v, dp = 4) => Math.round(num(v) * 10 ** dp) / 10 ** dp;
    out.push({
      kind: "pro",
      position: a.pda.toBase58(),
      nft_mint: a.mint.toBase58(),
      pool: poolKey,
      pair: sym ? `${sym}-SOL` : "?/SOL",
      base_mint: baseMint,
      lower_bin: toBin(lower),
      upper_bin: toBin(upper),
      active_bin: toBin(col),
      lower_tick: lower,
      upper_tick: upper,
      active_tick: cur,
      tick_spacing: sp,
      ranges: funded.length,
      tick_ranges: [...merged.values()].sort((a, b) => a.lower - b.lower)
        .map((r) => ({ lower: r.lower, upper: r.upper, liquidity: r.liquidity.toString() })),
      // In range while the active column touches the position (a fresh one-sided deploy sits
      // right next to it, like the active bin in classic DLMM).
      in_range: col + sp >= lower && col <= upper,
      // Real prices (token in SOL) of the range edges and the pool, for the PnL card chart.
      range_price_low: 1.0001 ** lower * 10 ** (decX - decY),
      range_price_high: 1.0001 ** upper * 10 ** (decX - decY),
      pool_price: Number(poolPriceUi(P.pool.sqrtPrice, decX, decY)),
      unclaimed_fees_usd: r(solMode ? feeSol : feeUsd),
      unclaimed_fees_sol: r(feeSol, 8),
      unclaimed_fees_true_usd: r(feeUsd),
      total_value_usd: r(solMode ? valueSol : valueUsd),
      total_value_true_usd: r(valueUsd),
      total_value_sol: r(valueSol, 6),
      pnl_sol: r(pnlSol, 6),
      pnl_pct_sol: r(pctSol, 2),
      collected_fees_sol: r(clSol, 8),
      sol_price_usd: solUsd,
      collected_fees_usd: r(solMode ? clSol : clUsd),
      collected_fees_true_usd: r(clUsd),
      pnl_usd: r(solMode ? pnlSol : pnlUsd),
      pnl_true_usd: r(pnlUsd),
      pnl_pct: r(solMode ? pctSol : pctUsd, 2),
      age_minutes: d?.created_at ? Math.floor((Date.now() - d.created_at * 1000) / 60000) : null,
      token_x_value_usd: r(xH * priceX),
    });
  }
  return out;
}

// ─── Reposition (close, then reopen around the current price) ─────

/**
 * Where a reposition puts the funds, given which side of the old range price is on.
 * Price above the range: the position holds only SOL → reopen below price ("y").
 * Price below the range: only token → reopen above price ("x"). Width stays the same.
 * Returns null while price is still inside the range (nothing to reposition).
 */
export function repositionSide({ active, lower, upper }) {
  if (active > upper) return "y";
  if (active < lower) return "x";
  return null;
}

/** Pro tick range of `columns` columns next to price on `side` ("y" below, "x" above). */
export function proRepositionTicks({ cur, spacing, columns, side }) {
  const n = Math.max(1, Math.round(columns));
  const f = floorTo(cur, spacing);
  return side === "x" ? { lower: f + spacing, upper: f + spacing + n * spacing, columns: n } : { lower: f - n * spacing, upper: f, columns: n };
}

/**
 * Reposition a Pro position: exit it fully (withdraw + claim + close), then deploy what came
 * out on the side price left it on, with the same width (columns) and strategy. One pinned
 * connection with a slot floor, so the deploy reads the balance after the close.
 * If the close lands but the new deploy fails, `partial` = funds are in the wallet, no position.
 */
export async function repositionPro({ position_address, pool_address, strategy, pool_name, columns: columnsOverride, amount_raw: wantRaw = null, amount_pct: pct = null }) {
  const conn = getPinnedConnection();
  let st;
  try {
    st = await readState(pool_address, position_address, conn);
  } catch (e) {
    return { success: false, error: e.message, position_missing: isPositionMissing(e.message) };
  }
  const funded = st.slots.filter((x) => x.unlocked > 0n || x.locked > 0n);
  if (!funded.length) return { success: false, error: "Posisi kosong, tidak ada yang dipindah." };
  const lower = Math.min(...funded.map((x) => x.lower));
  const upper = Math.max(...funded.map((x) => x.upper));
  const sp = st.spacing;
  const col = floorTo(st.cur, sp);
  // Same in-range rule as the Positions screen: the column touching either edge still counts.
  const side = col > upper ? "y" : col + sp < lower ? "x" : null;
  if (!side) return { success: false, error: "Posisi masih in range, tidak perlu reposition." };
  const columns = Number(columnsOverride) > 0 ? Math.round(Number(columnsOverride)) : (upper - lower) / sp;
  const strat = isProStrategy(strategy) ? strategy : "spot";
  const quoteSol = st.pool.tokenYMint.toBase58() === SOL_MINT;
  const want = wantRaw == null ? null : BigInt(wantRaw);
  const plan = { kind: "pro", side, columns, strategy: strat, old_range: [lower, upper], quote_sol: quoteSol, amount_raw: want, amount_pct: pct };
  if (process.env.DRY_RUN === "true") return { success: true, dry_run: true, plan };

  const wallet = getActiveKeypair();
  const me = wallet.publicKey;
  const before = await walletAmounts(conn, me, st);
  if (!quoteSol && side === "y" && before.lamports < RENT_RESERVE + 40_000_000n) {
    return { success: false, error: "SOL di wallet kurang buat sewa posisi baru + fee. Isi SOL dulu, posisi belum disentuh.", plan };
  }
  const close = await closePositionPro({ position_address, pool_address, conn });
  if (!close.success) return { success: false, error: `Exit gagal: ${close.error}`, plan };
  const after = await walletAmounts(conn, me, st);
  // Quote side: SOL in lamports (keep rent + fees free), any other quote (USDC, ...) by token balance.
  const got = side === "x" ? after.x - before.x : after.y - before.y;
  const free = side === "x" ? after.x : quoteSol ? after.lamports - RENT_RESERVE - 40_000_000n : after.y; // ~0.04 SOL for the new NFT/slots
  const pick = repositionAmount({ got, want, free, pct, fmt: (v) => (side === "y" && quoteSol ? `${Number(v) / 1e9} SOL` : String(v)) });
  if (pick.error) {
    return { success: false, partial: true, error: `Posisi lama sudah ditutup, tapi ${pick.error}. Aset ada di wallet.`, close_txs: close.close_txs, plan };
  }
  const amount = pick.amount;
  if (amount <= 0n) {
    return { success: false, partial: true, error: "Posisi lama sudah ditutup, tapi saldo hasil exit tidak terbaca. Aset ada di wallet.", close_txs: close.close_txs, plan };
  }
  const dep = await deployPositionPro({
    pool_address, strategy: strat, pool_name, conn, side, amount_raw: amount,
    ticks: (pool) => proRepositionTicks({ cur: pool.tickCurrentId, spacing: pool.tickSpacing, columns, side }),
  });
  if (!dep.success) {
    log("reposition_pro_error", `close ok, deploy gagal: ${dep.error}`);
    return { success: false, partial: !dep.partial, uncertain: !!dep.partial, error: dep.error, close_txs: close.close_txs, plan };
  }
  log("reposition_pro", `${position_address.slice(0, 8)} -> ${dep.position.slice(0, 8)} side ${side} ${strat} ${columns} kolom`);
  return { success: true, kind: "pro", plan, side, strategy: strat, amount_raw: amount, close_txs: close.close_txs, deploy: dep, position: dep.position };
}
