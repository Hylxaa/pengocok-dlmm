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
import { getConnection } from "../rpcs.js";
import { getActiveKeypair } from "../wallets.js";
import { log } from "../logger.js";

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

async function sendIxs(conn, wallet, ixs) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: CU_LIMIT }), ...ixs);
  return sendAndConfirmTransaction(conn, tx, [wallet], { commitment: "confirmed" });
}

/**
 * Run a sequence of SDK tx builders. Tries one merged transaction first; when it does
 * not fit, each builder is rebuilt from fresh chain state and sent on its own.
 */
async function runSteps(conn, wallet, builders, sigs) {
  const owner = wallet.publicKey;
  if (builders.length > 1) {
    const txs = [];
    for (const b of builders) txs.push(await b());
    const merged = mergeInstructions(txs, owner);
    if (txSize(merged, owner) <= TX_LIMIT) {
      sigs.push(await sendIxs(conn, wallet, merged));
      return;
    }
  }
  for (const b of builders) {
    const tx = await b();
    sigs.push(await sendIxs(conn, wallet, mergeInstructions([tx], owner)));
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

/** Active column index (tick / spacing), used as the "bin" for Auto. */
export async function getActiveColumnPro({ pool_address }) {
  const c = await proClient(getConnection());
  const pool = await c.state.fetchPool(new PublicKey(pool_address));
  return { binId: Math.floor(pool.tickCurrentId / pool.tickSpacing), tick: pool.tickCurrentId, spacing: pool.tickSpacing };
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
    decimals: side === "token" ? st.mintX.decimals : st.mintY.decimals,
    mint: (side === "token" ? st.pool.tokenXMint : st.pool.tokenYMint).toBase58(),
  };
}

const STRATEGY = { spot: "Spot", curve: "Curve", bid_ask: "BidAsk" };

/**
 * Withdraw the selected asset from a Pro position and re-add it with `strategy`.
 * Same result shape as the classic engine's withdrawAndAdd.
 */
export async function withdrawAndAddPro({ pool_address, position_address, side, strategy, owner }) {
  if (!STRATEGY[strategy]) return { success: false, error: `Strategy tidak valid: ${strategy}` };
  const conn = getConnection();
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
    const fresh = await readState(pool_address, position_address, conn);
    const sp = fresh.spacing;
    const f = floorTo(fresh.cur, sp);
    let [lo, hi] = plan.target;
    if (side === "token") lo = Math.max(lo, f + sp);
    else hi = Math.min(hi, f);
    const gotX = after.x - before.x;
    // Lamport delta also carries tx fees and refunded slot rent; the plan amount caps it below.
    const gotY = after.y - before.y + (after.ySol ? 10_000n * BigInt(removeTxs.length) : 0n);

    const keep = plan.keep.map((k) => {
      const need = amountsOf(fresh, k.lower, k.upper, k.liquidity);
      return { ...k, capX: need.x + need.x / 500n + 1n, capY: need.y + need.y / 500n + 1n };
    });
    const keepX = keep.reduce((a, k) => a + k.capX, 0n);
    const keepY = keep.reduce((a, k) => a + k.capY, 0n);
    let amount = side === "token" ? minBig(gotX - keepX, plan.amountRaw) : minBig(gotY - keepY, plan.amountRaw);
    if (side === "sol" && after.ySol) {
      const free = after.lamports - keepY - RENT_RESERVE;
      if (amount > free) amount = free;
    }
    if (lo >= hi) throw new Error(`Harga bergerak masuk ke range (tick ${fresh.cur}); aset disimpan di wallet`);
    if (amount <= 0n) throw new Error("Saldo hasil withdraw tidak terbaca");

    const start = fresh.slots.length;
    const room = MAX_SLOTS - start - keep.length;
    if (room < 1) throw new Error(`Slot posisi penuh (maks ${MAX_SLOTS} range); aset disimpan di wallet`);
    const s = fresh.s;
    const shape = s.buildLiquidityShape({
      strategy: s.StrategyType[STRATEGY[strategy]],
      minTickId: lo, maxTickId: hi - sp, tickSpacing: sp, currentTickId: fresh.cur,
      layout: s.LiquidityLayout.Vertical, maxRanges: room,
    });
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
    await runSteps(conn, wallet, step2, addTxs);
    log("flip_pro", `add ${side} ${strategy} ticks ${lo}..${hi} (${stratRanges.length} ranges, keep ${keep.length}): ${addTxs.join(", ")}`);
    return {
      success: true, kind: "pro", plan,
      activeBin: Math.floor(fresh.cur / sp), activeTick: fresh.cur,
      range: [lo, hi], amountRaw: amount, ranges: stratRanges.length,
      remove_txs: removeTxs, add_txs: addTxs,
    };
  } catch (e) {
    log("flip_pro_error", e.message);
    return { success: false, error: e.message, partial: removeTxs.length > 0 && addTxs.length === 0, remove_txs: removeTxs, add_txs: addTxs, plan };
  }
}

/** Claim every pending fee of a Pro position. */
export async function claimFeesPro({ position_address, pool_address }) {
  if (process.env.DRY_RUN === "true") return { dry_run: true, would_claim: position_address, message: "DRY RUN — no transaction sent" };
  try {
    const conn = getConnection();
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

/** Withdraw everything, claim fees and rewards, close the position (burns the NFT, returns rent). */
export async function closePositionPro({ position_address, pool_address }) {
  if (process.env.DRY_RUN === "true") return { dry_run: true, would_close: position_address, message: "DRY RUN — no transaction sent" };
  const sigs = [];
  try {
    const conn = getConnection();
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

async function proDeposits(wallet, pool) {
  try {
    const res = await fetch(`${PRO_API}/wallets/${wallet}/positions/pools/${pool}?status=open&page_size=50`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return {};
    const body = await res.json();
    return Object.fromEntries((body.data || []).map((p) => [p.position_address, p]));
  } catch (e) {
    log("pnl_pro_api", `${pool.slice(0, 8)}: ${e.message}`);
    return {};
  }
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
