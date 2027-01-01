// Lean DLMM engine — diangkat dari tools/dlmm.js repo agent, tanpa logika autonomous.
// Jalur on-chain: deploy (standar & wide-range), claim fees, close, active bin, search pools.
import { repositionAmount } from "./dlmmPro.js";
import {
  Connection,
  Keypair,
  PublicKey,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import BN from "bn.js";
import bs58 from "bs58";
import { config, MIN_SAFE_BINS_BELOW } from "../config.js";
import { log } from "../logger.js";
import { normalizeMint } from "./wallet.js";
import { getConnection as getActiveConnection, getPinnedConnection } from "../rpcs.js";
import { getActiveKeypair } from "../wallets.js";

// ─── Lazy SDK loader ───────────────────────────────────────────
// @meteora-ag/dlmm → @coral-xyz/anchor uses CJS directory imports
// that break in ESM on Node 24. Dynamic import defers loading until
// an actual on-chain call is needed.
let _DLMM = null;
let _StrategyType = null;
let _getBinIdFromPrice = null;
let _getPriceOfBinByBinId = null;
let _getBinArrayKeysCoverage = null;
let _getBinArrayIndexesCoverage = null;
let _deriveBinArrayBitmapExtension = null;
let _isOverflowDefaultBinArrayBitmap = null;
let _BIN_ARRAY_FEE = null;
let _BIN_ARRAY_BITMAP_FEE = null;

export async function getDLMM() {
  if (!_DLMM) {
    const mod = await import("@meteora-ag/dlmm");
    _DLMM = mod.default;
    _StrategyType = mod.StrategyType;
    _getBinIdFromPrice = mod.default?.getBinIdFromPrice;
    _getPriceOfBinByBinId = mod.getPriceOfBinByBinId;
    _getBinArrayKeysCoverage = mod.getBinArrayKeysCoverage;
    _getBinArrayIndexesCoverage = mod.getBinArrayIndexesCoverage;
    _deriveBinArrayBitmapExtension = mod.deriveBinArrayBitmapExtension;
    _isOverflowDefaultBinArrayBitmap = mod.isOverflowDefaultBinArrayBitmap;
    _BIN_ARRAY_FEE = mod.BIN_ARRAY_FEE;
    _BIN_ARRAY_BITMAP_FEE = mod.BIN_ARRAY_BITMAP_FEE;
  }
  return {
    DLMM: _DLMM,
    StrategyType: _StrategyType,
    getBinIdFromPrice: _getBinIdFromPrice,
    getPriceOfBinByBinId: _getPriceOfBinByBinId,
    getBinArrayKeysCoverage: _getBinArrayKeysCoverage,
    getBinArrayIndexesCoverage: _getBinArrayIndexesCoverage,
    deriveBinArrayBitmapExtension: _deriveBinArrayBitmapExtension,
    isOverflowDefaultBinArrayBitmap: _isOverflowDefaultBinArrayBitmap,
    BIN_ARRAY_FEE: _BIN_ARRAY_FEE,
    BIN_ARRAY_BITMAP_FEE: _BIN_ARRAY_BITMAP_FEE,
  };
}

// ─── Lazy wallet/connection init ──────────────────────────────
let _connection = null;
let _wallet = null;

function getConnection() {
  return getActiveConnection();
}

function getWallet() {
  return getActiveKeypair();
}

function getDlmmProgramId() {
  return new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
}

function formatSolFee(value) {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number.toFixed(8).replace(/0+$/, "").replace(/\.$/, "") : "unknown";
}

async function assertRangeDoesNotRequireBinArrayInitialization(pool, minBinId, maxBinId) {
  const {
    getBinArrayKeysCoverage,
    getBinArrayIndexesCoverage,
    deriveBinArrayBitmapExtension,
    isOverflowDefaultBinArrayBitmap,
    BIN_ARRAY_FEE,
    BIN_ARRAY_BITMAP_FEE,
  } = await getDLMM();

  if (!getBinArrayKeysCoverage || !getBinArrayIndexesCoverage) {
    throw new Error("Cannot verify Meteora bin-array initialization risk; refusing deploy.");
  }

  const programId = getDlmmProgramId();
  const poolPubkey = new PublicKey(pool.pubkey?.toString?.() || pool.lbPair?.publicKey?.toString?.() || pool.lbPair?.pubkey?.toString?.());
  const lower = new BN(Math.min(minBinId, maxBinId));
  const upper = new BN(Math.max(minBinId, maxBinId));
  const indexes = getBinArrayIndexesCoverage(lower, upper);
  const keys = getBinArrayKeysCoverage(lower, upper, poolPubkey, programId);
  const accounts = await getConnection().getMultipleAccountsInfo(keys, "confirmed");
  const missing = accounts
    .map((account, index) => account ? null : {
      index: indexes[index]?.toString?.() ?? String(index),
      address: keys[index].toString(),
    })
    .filter(Boolean);

  if (missing.length > 0) {
    const totalFee = missing.length * Number(BIN_ARRAY_FEE ?? 0.07143744);
    const sample = missing.slice(0, 3).map((entry) => `${entry.index}:${entry.address.slice(0, 8)}`).join(", ");
    throw new Error(
      `Deploy skipped: selected range requires ${missing.length} missing Meteora bin-array initialization(s) ` +
      `(~${formatSolFee(totalFee)} SOL non-refundable pool rent; ${formatSolFee(BIN_ARRAY_FEE ?? 0.07143744)} SOL each). ` +
      `Missing indexes: ${sample}${missing.length > 3 ? ", ..." : ""}. Pick an already-initialized range/pool.`,
    );
  }

  if (deriveBinArrayBitmapExtension && isOverflowDefaultBinArrayBitmap) {
    const needsBitmapExtension = indexes.some((index) => isOverflowDefaultBinArrayBitmap(index));
    if (needsBitmapExtension) {
      const [bitmapExtension] = deriveBinArrayBitmapExtension(poolPubkey, programId);
      const account = await getConnection().getAccountInfo(bitmapExtension, "confirmed");
      if (!account) {
        throw new Error(
          `Deploy skipped: selected range requires Meteora bin-array bitmap extension initialization ` +
          `(~${formatSolFee(BIN_ARRAY_BITMAP_FEE ?? 0.01180416)} SOL non-refundable pool rent). Pick a closer initialized range/pool.`,
        );
      }
    }
  }
}

// ─── Pool Cache ────────────────────────────────────────────────
const poolCache = new Map();

async function getPool(poolAddress) {
  const key = poolAddress.toString();
  if (!poolCache.has(key)) {
    const { DLMM } = await getDLMM();
    const pool = await DLMM.create(getConnection(), new PublicKey(poolAddress));
    poolCache.set(key, pool);
  }
  return poolCache.get(key);
}

/**
 * Pool bound to one pinned RPC, for write operations: building, simulating and confirming
 * every tx of the operation on the same RPC (rotating mid-deploy made the add-liquidity tx
 * simulate on an RPC that had not seen the just-created position: 0xbbf).
 */
async function poolOn(conn, poolAddress) {
  const { DLMM } = await getDLMM();
  return DLMM.create(conn, new PublicKey(poolAddress));
}

/** True when a tx failed only because the RPC node has not seen a just-created account yet. */
export function isNotVisibleYet(e) {
  const t = `${e?.message || ""} ${(e?.logs || e?.transactionLogs || []).join(" ")}`;
  return /AccountOwnedByWrongProgram|0xbbf|AccountNotInitialized|0xbc4|Minimum context slot|-32016/.test(t);
}

/**
 * sendAndConfirm with retries on "account not visible yet": Helius load-balances one URL over
 * several nodes, so the preflight simulation can land on a node a few slots behind the one
 * that confirmed the create tx. The failed attempt never reaches the chain (preflight only).
 */
export async function sendRetryVisible(conn, tx, signers, { tries = 6, delayMs = 1500, minContextSlot, send = sendAndConfirmTransaction } = {}) {
  // minContextSlot: a node that has not reached the create tx's slot refuses the preflight
  // (-32016, retried) instead of simulating against stale state.
  const opts = { commitment: "confirmed", ...(minContextSlot ? { minContextSlot } : {}) };
  for (let attempt = 1; ; attempt++) {
    try {
      return await send(conn, tx, signers, opts);
    } catch (e) {
      if (attempt >= tries || !isNotVisibleYet(e)) throw e;
      log("deploy", `account not visible on RPC node yet, retry ${attempt}/${tries - 1}`);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

/** Slot a confirmed signature landed in (0 when unknown). */
export async function slotOf(conn, sig) {
  const st = await conn.getSignatureStatus(sig).catch(() => null);
  return st?.value?.slot ?? 0;
}

/** Wait until `pubkey` is owned by `programId` (just-created account visible on this RPC). */
export async function waitForOwner(conn, pubkey, programId, { timeoutMs = 20000, delayMs = 500 } = {}) {
  const want = programId.toBase58();
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const info = await conn.getAccountInfo(pubkey, "confirmed").catch(() => null);
    if (info?.owner?.toBase58() === want) return true;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return false;
}

// unref: jangan tahan process hidup hanya demi pembersihan cache (smoke/test scripts)
setInterval(() => poolCache.clear(), 5 * 60 * 1000).unref();

// ─── Get Active Bin ────────────────────────────────────────────
export async function getActiveBin({ pool_address }) {
  pool_address = normalizeMint(pool_address);
  const pool = await getPool(pool_address);
  const activeBin = await pool.getActiveBin();

  return {
    binId: activeBin.binId,
    price: pool.fromPricePerLamport(Number(activeBin.price)),
    pricePerLamport: activeBin.price.toString(),
  };
}

// ─── Deploy Position ───────────────────────────────────────────
export async function deployPosition({
  pool_address,
  amount_sol, // legacy: will be used as amount_y if amount_y is not provided
  amount_x,
  amount_y,
  strategy,
  bins_below,
  bins_above,
  downside_pct,
  upside_pct,
  pool_name,
  base_fee,
}) {
  pool_address = normalizeMint(pool_address);
  const activeStrategy = strategy || config.strategy.strategy;
  let activeBinsBelow = bins_below ?? config.strategy.defaultBinsBelow ?? config.strategy.minBinsBelow;
  let activeBinsAbove = bins_above ?? 0;

  const { StrategyType, getBinIdFromPrice, getPriceOfBinByBinId } = await getDLMM();
  const conn = getPinnedConnection(); // one RPC for create + add
  const pool = await poolOn(conn, pool_address);
  const baseMint = pool.lbPair.tokenXMint.toString();
  const activeBin = await pool.getActiveBin();
  const actualBinStep = pool.lbPair.binStep;
  const activePrice = Number(getPriceOfBinByBinId(activeBin.binId, actualBinStep).toString());

  if (downside_pct != null || upside_pct != null) {
    const downsidePct = Math.max(0, Number(downside_pct ?? 0));
    const upsidePct = Math.max(0, Number(upside_pct ?? 0));

    if (!Number.isFinite(downsidePct) || !Number.isFinite(upsidePct)) {
      throw new Error("downside_pct and upside_pct must be valid numbers.");
    }
    if (downsidePct >= 100) {
      throw new Error("downside_pct must be less than 100.");
    }

    const lowerTargetPrice = activePrice * (1 - downsidePct / 100);
    const upperTargetPrice = activePrice * (1 + upsidePct / 100);
    const lowerBinId = getBinIdFromPrice(lowerTargetPrice, actualBinStep, true);
    const upperBinId = getBinIdFromPrice(upperTargetPrice, actualBinStep, false);

    activeBinsBelow = Math.max(0, activeBin.binId - lowerBinId);
    activeBinsAbove = Math.max(0, upperBinId - activeBin.binId);
  }

  const strategyMap = {
    spot: StrategyType.Spot,
    curve: StrategyType.Curve,
    bid_ask: StrategyType.BidAsk,
  };

  const strategyType = strategyMap[activeStrategy];
  if (strategyType === undefined) {
    throw new Error(`Invalid strategy: ${activeStrategy}. Use spot, curve, or bid_ask.`);
  }

  // Calculate amounts — bot manual: amount wajib eksplisit dari user.
  const finalAmountY = Number(amount_y ?? amount_sol ?? 0);
  const finalAmountX = Number(amount_x ?? 0);
  if (!Number.isFinite(finalAmountY) || !Number.isFinite(finalAmountX) || finalAmountY < 0 || finalAmountX < 0) {
    throw new Error("Invalid deploy amount: amount_x and amount_y must be valid non-negative numbers.");
  }
  if (finalAmountX > 0) {
    throw new Error("Unsupported deploy amount: this bot only supports single-side SOL deploys. Use amount_y/amount_sol and keep amount_x=0.");
  }
  if (finalAmountY <= 0) {
    throw new Error("Invalid deploy amount: provide a positive amount_y/amount_sol.");
  }
  const isSingleSidedSol = finalAmountX <= 0 && finalAmountY > 0;
  /* __UPSIDEHEADROOM__ single-side SOL: bins_above/upside_pct = HEADROOM KOSONG di atas harga
     (likuiditas SOL tetap hanya <= active bin; bin atas menunda deteksi OOR-atas).
     Default semua deploy: config.management.deployUpsidePct (0 = mati). */
  if (isSingleSidedSol && Number(bins_above ?? 0) === 0 && upside_pct == null) {
    const defUp = Number(config.management?.deployUpsidePct ?? 3);
    if (Number.isFinite(defUp) && defUp > 0) {
      const upTargetPrice = activePrice * (1 + defUp / 100);
      const upBinId = getBinIdFromPrice(upTargetPrice, actualBinStep, false);
      activeBinsAbove = Math.max(0, upBinId - activeBin.binId);
    } else {
      activeBinsAbove = 0;
    }
  }
  activeBinsBelow = Number(activeBinsBelow);
  activeBinsAbove = Number(activeBinsAbove);
  if (!Number.isFinite(activeBinsBelow) || !Number.isFinite(activeBinsAbove)) {
    throw new Error("Invalid bin range: bins_below and bins_above must be valid numbers.");
  }
  if (activeBinsBelow < 0 || activeBinsAbove < 0) {
    throw new Error("Invalid bin range: bins_below and bins_above cannot be negative.");
  }
  if (!Number.isInteger(activeBinsBelow) || !Number.isInteger(activeBinsAbove)) {
    throw new Error("Invalid bin range: bins_below and bins_above must be whole-bin integers.");
  }
  const minBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Number(config.strategy.minBinsBelow ?? MIN_SAFE_BINS_BELOW));
  const totalBins = activeBinsBelow + activeBinsAbove;
  if (totalBins < minBinsBelow) {
    throw new Error(
      `Invalid deploy range: total bins ${totalBins} is below minimum ${minBinsBelow}. Refusing 1-bin/tiny-range deploy.`,
    );
  }

  if (process.env.DRY_RUN === "true") {
    return {
      dry_run: true,
      would_deploy: {
        pool_address,
        strategy: activeStrategy,
        bins_below: activeBinsBelow,
        bins_above: activeBinsAbove,
        downside_pct: downside_pct ?? null,
        upside_pct: upside_pct ?? null,
        amount_x: finalAmountX,
        amount_y: finalAmountY,
        wide_range: totalBins > 69,
      },
      message: "DRY RUN — no transaction sent",
    };
  }

  const isWideRange = totalBins > 69;
  const minBinId = activeBin.binId - activeBinsBelow;
  const maxBinId = activeBin.binId + activeBinsAbove; /* __UPSIDEHEADROOM__ headroom kosong ikut range */

  if (minBinId > maxBinId) {
    throw new Error(`Invalid bin range: ${minBinId} -> ${maxBinId}`);
  }
  /* __UPSIDEHEADROOM2__ single-side SOL boleh berakhir DI ATAS active bin (headroom kosong),
     tapi tidak boleh berakhir di bawahnya. */
  if (isSingleSidedSol && maxBinId < activeBin.binId) {
    throw new Error(
      `Single-side SOL deploy must end at or above the SDK active bin. Expected >= ${activeBin.binId}, got ${maxBinId}.`,
    );
  }

  await assertRangeDoesNotRequireBinArrayInitialization(pool, minBinId, maxBinId);

  const minPrice = Number(getPriceOfBinByBinId(minBinId, actualBinStep).toString());
  const maxPrice = Number(getPriceOfBinByBinId(maxBinId, actualBinStep).toString());
  const downsideCoveragePct = activePrice > 0 ? ((activePrice - minPrice) / activePrice) * 100 : null;
  const upsideCoveragePct = activePrice > 0 ? ((maxPrice - activePrice) / activePrice) * 100 : null;
  const totalWidthPct = minPrice > 0 ? ((maxPrice - minPrice) / minPrice) * 100 : null;

  // Read base fee directly from pool — baseFactor * binStep / 10^6 gives fee in %
  const baseFactor = pool.lbPair.parameters?.baseFactor ?? 0;
  const actualBaseFee = base_fee ?? (baseFactor > 0 ? parseFloat((baseFactor * actualBinStep / 1e6 * 100).toFixed(4)) : null);

  const totalYLamports = new BN(Math.floor(finalAmountY * 1e9));
  const totalXLamports = new BN(0); // single-sided SOL only

  const wallet = getWallet();
  const newPosition = Keypair.generate();

  log("deploy", `Pool: ${pool_address}`);
  log("deploy", `Strategy: ${activeStrategy}, Bins: ${minBinId} to ${maxBinId} (${totalBins} bins${isWideRange ? " — WIDE RANGE" : ""})`);
  log("deploy", `Amount: ${finalAmountX} X, ${finalAmountY} Y`);
  log("deploy", `Position: ${newPosition.publicKey.toString()}`);

  try {
    const txHashes = [];

    if (isWideRange) {
      // ── Wide Range Path (>69 bins) ─────────────────────────────────
      // Solana limits inner instruction realloc to 10240 bytes, so we can't create
      // a large position in a single initializePosition ix.
      // Solution: createExtendedEmptyPosition (returns Transaction | Transaction[]),
      //           then addLiquidityByStrategyChunkable (returns Transaction[]).

      // Phase 1: Create empty position (may be multiple txs)
      const createTxs = await pool.createExtendedEmptyPosition(
        minBinId,
        maxBinId,
        newPosition.publicKey,
        wallet.publicKey,
      );
      const createTxArray = Array.isArray(createTxs) ? createTxs : [createTxs];
      for (let i = 0; i < createTxArray.length; i++) {
        const signers = i === 0 ? [wallet, newPosition] : [wallet];
        let txHash;
        try {
          txHash = await sendAndConfirmTransaction(conn, createTxArray[i], signers);
        } catch (e) {
          if (i > 0 || !/Simulation failed|simulation failed/.test(e?.message || "")) {
            e.positionLeftOpen = true;
            e.message = `${e.message}\nStatus transaksi belum pasti, posisi ${newPosition.publicKey.toString()} mungkin sudah terbuka. Cek 📊 Positions sebelum deploy ulang.`;
          }
          throw e;
        }
        txHashes.push(txHash);
        log("deploy", `Create tx ${i + 1}/${createTxArray.length}: ${txHash}`);
      }

      // Phase 2: Add liquidity (may be multiple txs). The position must be visible first,
      // otherwise the add simulates against a missing account (AccountOwnedByWrongProgram 0xbbf).
      // Everything after the create sits inside this try: a failure while BUILDING the add txs
      // must clean up the empty position exactly like a failure while sending them.
      try {
        const createSlot = await slotOf(conn, txHashes[txHashes.length - 1]);
        await waitForOwner(conn, newPosition.publicKey, pool.program.programId);
        const addTxs = await pool.addLiquidityByStrategyChunkable({
          positionPubKey: newPosition.publicKey,
          user: wallet.publicKey,
          totalXAmount: totalXLamports,
          totalYAmount: totalYLamports,
          strategy: { minBinId, maxBinId, strategyType },
          slippage: 10, // 10%
        });
        const addTxArray = Array.isArray(addTxs) ? addTxs : [addTxs];
        for (let i = 0; i < addTxArray.length; i++) {
          const txHash = await sendRetryVisible(conn, addTxArray[i], [wallet], { minContextSlot: createSlot });
          txHashes.push(txHash);
          log("deploy", `Add liquidity tx ${i + 1}/${addTxArray.length}: ${txHash}`);
        }
      } catch (addErr) {
        // Create landed but no liquidity went in: close the empty position right away so a
        // failed deploy never leaves an empty position (rent comes back to the wallet).
        const addsLanded = txHashes.length - createTxArray.length;
        if (addsLanded === 0) {
          try {
            const fresh = await poolOn(conn, pool_address);
            const closeTx = await fresh.closePositionIfEmpty({ owner: wallet.publicKey, position: await fresh.getPosition(newPosition.publicKey) });
            const sig = await sendAndConfirmTransaction(conn, closeTx, [wallet]);
            log("deploy_error", `add gagal, posisi kosong ${newPosition.publicKey.toString().slice(0, 8)} langsung ditutup: ${sig}`);
            addErr.message = `${addErr.message}\nPosisi kosong sudah ditutup otomatis, sewa balik ke wallet.`;
          } catch (closeErr) {
            log("deploy_error", `posisi kosong ${newPosition.publicKey.toString().slice(0, 8)} gagal ditutup: ${closeErr.message}`);
            addErr.positionLeftOpen = true;
          }
        } else {
          // Posisi SUDAH live on-chain (create landed) dengan liquidity parsial.
          log("deploy_error", `PARTIAL DEPLOY (${addErr.message}) — posisi ${newPosition.publicKey.toString().slice(0, 8)} live on-chain dgn liquidity parsial. Cek 📊 Positions lalu exit manual bila perlu.`);
          addErr.positionLeftOpen = true;
        }
        throw addErr;
      }
    } else {
      // ── Standard Path (≤69 bins) ─────────────────────────────────
      const tx = await pool.initializePositionAndAddLiquidityByStrategy({
        positionPubKey: newPosition.publicKey,
        user: wallet.publicKey,
        totalXAmount: totalXLamports,
        totalYAmount: totalYLamports,
        strategy: { maxBinId, minBinId, strategyType },
        slippage: 1000, // 10% in bps
      });
      try {
        txHashes.push(await sendAndConfirmTransaction(conn, tx, [wallet, newPosition]));
      } catch (e) {
        // Preflight rejection = nothing sent. Otherwise (confirm timeout) it may have landed.
        if (!/Simulation failed|simulation failed/.test(e?.message || "")) {
          e.positionLeftOpen = true;
          e.message = `${e.message}\nStatus transaksi belum pasti, posisi ${newPosition.publicKey.toString()} mungkin sudah terbuka. Cek 📊 Positions sebelum deploy ulang.`;
        }
        throw e;
      }
    }

    log("deploy", `SUCCESS — ${txHashes.length} tx(s): ${txHashes[0]}`);

    return {
      success: true,
      position: newPosition.publicKey.toString(),
      pool: pool_address,
      pool_name,
      base_mint: baseMint,
      bin_range: { min: minBinId, max: maxBinId, active: activeBin.binId },
      price_range: { min: minPrice, max: maxPrice },
      range_coverage: {
        downside_pct: downsideCoveragePct,
        upside_pct: upsideCoveragePct,
        width_pct: totalWidthPct,
        active_price: activePrice,
      },
      bin_step: actualBinStep,
      base_fee: actualBaseFee,
      strategy: activeStrategy,
      wide_range: isWideRange,
      amount_x: finalAmountX,
      amount_y: finalAmountY,
      txs: txHashes,
    };
  } catch (error) {
    log("deploy_error", error.message);
    return { success: false, error: error.message, partial: !!error.positionLeftOpen };
  }
}

// ─── Search Pools by Query ─────────────────────────────────────
// One shape for every pool the deploy flow sees (search results).
export function mapClassicPool(p) {
  return {
    kind: "dlmm",
    pool: p.address || p.pool_address,
    name: p.name,
    bin_step: p.pool_config?.bin_step ?? p.bin_step ?? p.dlmm_params?.bin_step,
    fee_pct: p.pool_config?.base_fee_pct ?? p.base_fee_percentage ?? p.fee_pct,
    tvl: p.tvl ?? p.liquidity,
    volume_24h: p.volume?.["24h"] ?? p.volume?.h24 ?? p.trade_volume_24h,
    fees_24h: p.fees?.["24h"] ?? null,
    // 0 = InputOnly (fee in whichever token enters the swap: base + quote), 1 = OnlyY (quote only)
    collect_fee_mode: p.pool_config?.collect_fee_mode ?? null,
    token_x: { symbol: p.mint_x_symbol ?? p.token_x?.symbol, mint: p.mint_x ?? p.token_x?.address },
    token_y: { symbol: p.mint_y_symbol ?? p.token_y?.symbol, mint: p.mint_y ?? p.token_y?.address },
  };
}

export function mapProPool(p) {
  return {
    kind: "pro",
    pool: p.address,
    name: p.name,
    tick_spacing: p.pool_config?.tick_spacing ?? null,
    fee_pct: p.pool_config?.base_fee_pct ?? null,
    tvl: p.tvl,
    volume_24h: p.volume?.["24h"] ?? null,
    fees_24h: p.fees?.["24h"] ?? null,
    // 0 = OutputToken (fee in X or Y depending on direction: base + quote), 1 = OnlyY (quote only)
    collect_fee_mode: p.pool_config?.collect_fee_mode ?? null,
    token_x: { symbol: p.token_x?.symbol, mint: p.token_x?.address },
    token_y: { symbol: p.token_y?.symbol, mint: p.token_y?.address },
  };
}

export async function searchPools({ query, limit = 10 }) {
  const url = `https://dlmm.datapi.meteora.ag/pools?query=${encodeURIComponent(query)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Pool search API error: ${res.status} ${res.statusText}`);
  const data = await res.json();
  const pools = (Array.isArray(data) ? data : data.data || []).slice(0, limit);
  return { query, total: pools.length, pools: pools.map(mapClassicPool) };
}

/** DLMM Pro (tick) pools for a token, from Meteora's Pro data API. */
export async function searchProPools({ query, limit = 10 }) {
  const url = `https://dlmm-pro.datapi.meteora.ag/pools?query=${encodeURIComponent(query)}&page_size=${limit}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Pro pool search API error: ${res.status} ${res.statusText}`);
  const data = await res.json();
  const pools = (Array.isArray(data) ? data : data.data || []).slice(0, limit);
  return { query, total: pools.length, pools: pools.map(mapProPool) };
}

// ─── Claim Fees ────────────────────────────────────────────────
export async function claimFees({ position_address, pool_address }) {
  position_address = normalizeMint(position_address);
  pool_address = normalizeMint(pool_address);
  if (process.env.DRY_RUN === "true") {
    return { dry_run: true, would_claim: position_address, message: "DRY RUN — no transaction sent" };
  }

  try {
    log("claim", `Claiming fees for position: ${position_address}`);
    const wallet = getWallet();
    poolCache.delete(pool_address);
    const conn = getPinnedConnection();
    const pool = await poolOn(conn, pool_address);

    const positionData = await pool.getPosition(new PublicKey(position_address));
    const txs = await pool.claimSwapFee({
      owner: wallet.publicKey,
      position: positionData,
    });
    if (!txs || txs.length === 0) {
      return { success: false, error: "No fees to claim — transaction is empty" };
    }

    const txHashes = [];
    for (const tx of txs) {
      const txHash = await sendAndConfirmTransaction(conn, tx, [wallet]);
      txHashes.push(txHash);
    }
    log("claim", `SUCCESS txs: ${txHashes.join(", ")}`);

    return { success: true, position: position_address, txs: txHashes, base_mint: pool.lbPair.tokenXMint.toString() };
  } catch (error) {
    log("claim_error", error.message);
    return { success: false, error: error.message };
  }
}

// ─── Close Position ────────────────────────────────────────────
export async function closePosition({ position_address, pool_address, conn: given }) {
  position_address = normalizeMint(position_address);
  pool_address = normalizeMint(pool_address);
  if (process.env.DRY_RUN === "true") {
    return { dry_run: true, would_close: position_address, message: "DRY RUN — no transaction sent" };
  }

  try {
    log("close", `Closing position: ${position_address}`);
    const wallet = getWallet();

    poolCache.delete(pool_address);
    const conn = given || getPinnedConnection(); // one RPC for claim + remove + close
    const pool = await poolOn(conn, pool_address);
    const positionPubKey = new PublicKey(position_address);
    const claimTxHashes = [];
    const closeTxHashes = [];

    // ─── Pre-flight: one read; also tells whether the position is still open ───
    // Prevents "AccountOwnedByWrongProgram" (0xbbf) on already-closed positions.
    let posData;
    try {
      posData = await pool.getPosition(positionPubKey);
    } catch {
      log("close", "Position not found on-chain — treating as already closed");
      return {
        success: true,
        already_closed: true,
        position: position_address,
        pool: pool_address,
        claim_txs: [],
        close_txs: [],
        txs: [],
        base_mint: pool.lbPair.tokenXMint.toString(),
        note: "Position was already closed on-chain. No transaction sent.",
      };
    }
    const processed = posData?.positionData;
    const closeFromBinId = processed?.lowerBinId ?? -887272;
    const closeToBinId = processed?.upperBinId ?? 887272;
    const bins = Array.isArray(processed?.positionBinData) ? processed.positionBinData : [];
    // Unknown layout → assume liquidity (safe path: remove + claim + close).
    const hasLiquidity = processed ? bins.some((bin) => new BN(bin.positionLiquidity || "0").gt(new BN(0))) : true;

    // ─── Step 1: separate claim only when there is no liquidity to remove ───
    // removeLiquidity(shouldClaimAndClose) already claims fees + rewards and closes in the
    // same tx, so a separate claim would just cost an extra confirmation.
    if (!hasLiquidity) try {
      log("close", `Step 1: Claiming fees for ${position_address}`);
      const claimTxs = await pool.claimSwapFee({
        owner: wallet.publicKey,
        position: posData,
      });
      if (claimTxs && claimTxs.length > 0) {
        for (const tx of claimTxs) {
          const claimHash = await sendAndConfirmTransaction(conn, tx, [wallet]);
          claimTxHashes.push(claimHash);
        }
        log("close", `Step 1 OK (claim only): ${claimTxHashes.join(", ")}`);
      }
    } catch (e) {
      log("close_warn", `Step 1 (Claim) failed or nothing to claim: ${e.message}`);
    }

    // ─── Step 2: Remove Liquidity & Close ──────────────────────
    if (hasLiquidity) {
      log("close", `Step 2: Removing liquidity and closing account`);
      const closeTx = await pool.removeLiquidity({
        user: wallet.publicKey,
        position: positionPubKey,
        fromBinId: closeFromBinId,
        toBinId: closeToBinId,
        bps: new BN(10000),
        shouldClaimAndClose: true,
      });

      for (const tx of Array.isArray(closeTx) ? closeTx : [closeTx]) {
        const txHash = await sendAndConfirmTransaction(conn, tx, [wallet]);
        closeTxHashes.push(txHash);
      }
    } else {
      log("close", `Step 2: No position liquidity detected, closing account`);
      const closeTx = await pool.closePosition({
        owner: wallet.publicKey,
        position: { publicKey: positionPubKey },
      });
      const txHash = await sendAndConfirmTransaction(conn, closeTx, [wallet]);
      closeTxHashes.push(txHash);
    }
    const txHashes = [...claimTxHashes, ...closeTxHashes];
    log("close", `SUCCESS txs: ${txHashes.join(", ")}`);
    // No fixed wait: txs are confirmed; the sell step reads the token balance directly.

    return {
      success: true,
      position: position_address,
      pool: pool_address,
      claim_txs: claimTxHashes,
      close_txs: closeTxHashes,
      txs: txHashes,
      base_mint: pool.lbPair.tokenXMint.toString(),
    };
  } catch (error) {
    log("close_error", error.message);
    return { success: false, error: error.message };
  }
}

// ─── Withdraw & Add (flip one side of a position with a new strategy) ─────────
// Only bins that hold the selected asset alone are touched: token-only bins sit
// above the active bin, SOL-only bins below it. Mixed bins and the active bin are
// skipped. The position and its range stay unchanged; nothing is sold or closed.

const toBig = (v) => {
  const s = String(v ?? "0").split(".")[0];
  return /^-?\d+$/.test(s) ? BigInt(s) : 0n;
};

/** Bins holding only the selected asset, excluding the active bin and mixed bins. */
export function selectFlipBins(bins, activeBin, side) {
  const isToken = side === "token";
  const targets = bins.filter((b) => {
    if (b.binId === activeBin) return false;
    const x = toBig(b.positionXAmount), y = toBig(b.positionYAmount);
    return isToken ? (b.binId > activeBin && x > 0n && y === 0n) : (b.binId < activeBin && y > 0n && x === 0n);
  });
  return {
    binIds: targets.map((b) => b.binId).sort((a, b) => a - b),
    amountRaw: targets.reduce((sum, b) => sum + (isToken ? toBig(b.positionXAmount) : toBig(b.positionYAmount)), 0n),
  };
}

/**
 * Bins the flipped asset is put back into: the whole side of the position, not only the bins
 * that held it. Token side runs to the position's upper edge, SOL side down to its lower edge.
 * Bins on that side that were empty (e.g. the top bin of a SOL deploy, which ends at the active
 * bin) used to stay empty after a token flip. addBackClassic still clamps to the live active bin.
 */
export function flipAddRange({ side, fromBinId, toBinId, lower, upper }) {
  if (side === "token") return { fromBinId, toBinId: Number.isInteger(upper) ? Math.max(toBinId, upper) : toBinId };
  return { fromBinId: Number.isInteger(lower) ? Math.min(fromBinId, lower) : fromBinId, toBinId };
}

/** Read-only plan: which bins would be flipped and how much is in them. */
export async function planWithdrawAdd({ pool_address, position_address, side }) {
  poolCache.delete(pool_address);
  const pool = await getPool(pool_address);
  const active = await pool.getActiveBin();
  const pos = await pool.getPosition(new PublicKey(position_address));
  const data = pos.positionData;
  const bins = Array.isArray(data?.positionBinData) ? data.positionBinData : [];
  const isToken = side === "token";
  const { binIds: ids, amountRaw } = selectFlipBins(bins, active.binId, side);
  return {
    side,
    pool,
    lower: data?.lowerBinId ?? null,
    upper: data?.upperBinId ?? null,
    activeBin: active.binId,
    price: pool.fromPricePerLamport(Number(active.price)).toString(),
    binIds: ids,
    fromBinId: ids[0] ?? null,
    toBinId: ids.at(-1) ?? null,
    amountRaw,
    decimals: isToken ? pool.tokenX.mint.decimals : pool.tokenY.mint.decimals,
    mint: (isToken ? pool.lbPair.tokenXMint : pool.lbPair.tokenYMint).toString(),
  };
}

async function sideBalance(conn, owner, plan) {
  if (plan.side === "sol") return BigInt(await conn.getBalance(owner, "confirmed"));
  const res = await conn.getParsedTokenAccountsByOwner(owner, { mint: new PublicKey(plan.mint) }, "confirmed");
  return res.value.reduce((s, a) => s + toBig(a.account.data.parsed?.info?.tokenAmount?.amount), 0n);
}

/**
 * Withdraw 100% from the selected side's bins and re-add the same asset into the
 * same bins with `strategy`. `owner` defaults to the active wallet.
 */
export const FLIP_ADD_ATTEMPTS = 4;

/** Token program rejected the deposit transfer: the wallet holds less than the add asks for. */
export function isInsufficientFunds(e) {
  const t = `${e?.message || ""} ${(e?.logs || e?.transactionLogs || []).join(" ")}`;
  return /Error: insufficient funds/i.test(t);
}
const isRetryableAdd = (e) => {
  const t = `${e?.message || ""}`;
  return isInsufficientFunds(e) || /ExceededAmountSlippageTolerance|ExceededBinSlippageTolerance|Blockhash not found|BlockhashNotFound/i.test(t);
};

/**
 * Amount for re-add attempt `n`. Attempts 1-2 put back everything that came out (a fresh active
 * bin usually fixes it). Attempts 3-4 keep back 1 / 2 bin steps (stepBps / 1e4) so a price that
 * keeps falling still fits the wallet; the small rest stays in the wallet and is reported.
 */
export function flipAddAmount(amount, stepBps, attempt) {
  const keep = BigInt(Math.max(0, Math.min(attempt - 2, 2))) * BigInt(stepBps);
  return (amount * (10000n - keep)) / 10000n;
}

export async function withdrawAndAdd({ pool_address, position_address, side, strategy, owner, beforeSend = null }) {
  const { StrategyType } = await getDLMM();
  const strategyType = { spot: StrategyType.Spot, curve: StrategyType.Curve, bid_ask: StrategyType.BidAsk }[strategy];
  if (strategyType === undefined) return { success: false, error: `Strategy tidak valid: ${strategy}` };
  let plan;
  try {
    plan = await planWithdrawAdd({ pool_address, position_address, side });
  } catch (e) {
    return { success: false, error: e.message, position_missing: /not found|Account does not exist|discriminator/i.test(e.message) };
  }
  if (!plan.binIds.length || plan.amountRaw <= 0n) {
    return { success: true, skipped: true, reason: `Tidak ada bin ${side === "token" ? "token" : "SOL"}-only untuk diproses.`, plan };
  }
  if (process.env.DRY_RUN === "true") {
    return { success: true, dry_run: true, plan, message: "DRY RUN — no transaction sent" };
  }

  const wallet = owner || getWallet();
  const conn = getPinnedConnection(); // one RPC for withdraw + balance read + add
  const positionPubKey = new PublicKey(position_address);
  const removeTxs = [];
  const addTxs = [];
  let resume = null; // what a failed add left in the wallet, for "🔁 Add ulang"
  try {
    const before = await sideBalance(conn, wallet.publicKey, plan);
    const wpool = await poolOn(conn, pool_address);
    const txs = await wpool.removeLiquidity({
      user: wallet.publicKey,
      position: positionPubKey,
      fromBinId: plan.fromBinId,
      toBinId: plan.toBinId,
      bps: new BN(10000),
      shouldClaimAndClose: false,
    });
    for (const tx of Array.isArray(txs) ? txs : [txs]) removeTxs.push(await sendAndConfirmTransaction(conn, tx, [wallet]));
    log("flip", `withdraw ${side} bins ${plan.fromBinId}..${plan.toBinId}: ${removeTxs.join(", ")}`);

    const after = await sideBalance(conn, wallet.publicKey, plan);
    // Re-add only what actually came back (SOL delta is net of tx fees).
    let amount = after - before;
    if (amount > plan.amountRaw) amount = plan.amountRaw;
    if (amount <= 0n) throw new Error("Saldo hasil withdraw tidak terbaca");
    const range = flipAddRange({ side, fromBinId: plan.fromBinId, toBinId: plan.toBinId, lower: plan.lower, upper: plan.upper });
    resume = { kind: "dlmm", side, mint: plan.mint, amount: amount.toString(), ...range };
    const res = await addBackClassic({ conn, wallet, pool_address, positionPubKey, side, strategy, strategyType, amount, ...range, addTxs, beforeSend, baseline: before, mint: plan.mint });
    return { success: true, plan, activeBin: res.active, range: [res.lo, res.hi], amountRaw: res.use, remove_txs: removeTxs, add_txs: addTxs };
  } catch (e) {
    log("flip_error", e.message);
    const partial = removeTxs.length > 0 && addTxs.length === 0;
    return { success: false, error: e.message, partial, resume: partial ? resume : null, remove_txs: removeTxs, add_txs: addTxs, plan };
  }
}

/**
 * Add step of a classic flip, shared by the flip and by "🔁 Add ulang" after a failed add.
 */
async function addBackClassic({ conn, wallet, pool_address, positionPubKey, side, strategy, strategyType, amount, fromBinId, toBinId, addTxs, beforeSend = null, baseline = null, mint = null }) {
  {
    // The add's per-bin amounts are fixed relative to the active bin read when it is built. If
    // the price moves before it lands (live pump token), the program spreads the same shape from
    // the new active bin and needs ~1 bin step more per bin moved; the wallet then lacks it and
    // the token transfer fails "insufficient funds" (real case 5HpBQSjs, bin step 80 = ~0.8%/bin).
    // So: rebuild on a fresh active bin and retry, giving up a little more headroom each time.
    const stepBps = BigInt(Math.max(1, Number((await poolOn(conn, pool_address)).lbPair.binStep)));
    let res = null;
    for (let attempt = 1; ; attempt++) {
      poolCache.delete(pool_address);
      const pool = await poolOn(conn, pool_address);
      const active = (await pool.getActiveBin()).binId;
      let lo = fromBinId, hi = toBinId;
      if (side === "token") lo = Math.max(lo, active + 1);
      else hi = Math.min(hi, active - 1);
      if (lo > hi) throw new Error(`Harga bergerak masuk ke range (${active}); aset disimpan di wallet`);
      const use = flipAddAmount(amount, stepBps, attempt);
      try {
        const add = await pool.addLiquidityByStrategyChunkable({
          positionPubKey,
          user: wallet.publicKey,
          totalXAmount: new BN(side === "token" ? use.toString() : "0"),
          totalYAmount: new BN(side === "sol" ? use.toString() : "0"),
          strategy: { minBinId: lo, maxBinId: hi, strategyType, singleSidedX: side === "token" },
          slippage: 10,
        });
        const list = Array.isArray(add) ? add : [add];
        for (const [i, tx] of list.entries()) {
          if (i === 0 && beforeSend) await beforeSend(attempt);
          addTxs.push(await sendAndConfirmTransaction(conn, tx, [wallet]));
        }
        res = { active, lo, hi, use };
        break;
      } catch (e) {
        // Nothing landed yet and the failure is a moved price / stale quote: rebuild and retry.
        if (addTxs.length || attempt >= FLIP_ADD_ATTEMPTS || !isRetryableAdd(e)) throw e;
        log("flip", `add retry ${attempt}/${FLIP_ADD_ATTEMPTS - 1}: ${isInsufficientFunds(e) ? "price moved (insufficient funds)" : "price moved / stale quote"}`);
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    log("flip", `add ${side} ${strategy} bins ${res.lo}..${res.hi}: ${addTxs.join(", ")}`);
    // The program spreads the shape from the active bin it sees when the tx lands. Price one bin
    // UP (token side) / DOWN (SOL side) since the build = ~1 bin step of the asset is not taken
    // and stays in the wallet (real case QQia5CGj: built at -554, landed at -553, 1% = 2514596668
    // PS3 left; the close then sold only what the close returned). Put that rest back too.
    if (baseline != null) await topUpLeftover({ conn, wallet, pool_address, positionPubKey, side, strategy, strategyType, amount, fromBinId, toBinId, addTxs, baseline, mint, res });
    return res;
  }
}

/** Rest of a flip still in the wallet: worth another add above this (0.1% of the flip, and on SOL > 0.002 SOL). */
export function flipLeftover({ have, baseline, amount, side }) {
  const left = have - baseline;
  if (left <= 0n) return 0n;
  const min = amount / 1000n + (side === "sol" ? 2_000_000n : 0n);
  return left > min ? left : 0n;
}

async function topUpLeftover({ conn, wallet, pool_address, positionPubKey, side, strategy, strategyType, amount, fromBinId, toBinId, addTxs, baseline, mint, res }) {
  for (let round = 1; round <= 2; round++) {
    try {
      const have = await sideBalance(conn, wallet.publicKey, { side, mint });
      // SOL side: leave ~0.01 SOL of the rest for the top-up tx fee.
      const left = flipLeftover({ have, baseline, amount, side }) - (side === "sol" ? 10_000_000n : 0n);
      if (left <= 0n) return;
      poolCache.delete(pool_address);
      const pool = await poolOn(conn, pool_address);
      const active = (await pool.getActiveBin()).binId;
      let lo = fromBinId, hi = toBinId;
      if (side === "token") lo = Math.max(lo, active + 1);
      else hi = Math.min(hi, active - 1);
      if (lo > hi) return;
      const add = await pool.addLiquidityByStrategyChunkable({
        positionPubKey, user: wallet.publicKey,
        totalXAmount: new BN(side === "token" ? left.toString() : "0"),
        totalYAmount: new BN(side === "sol" ? left.toString() : "0"),
        strategy: { minBinId: lo, maxBinId: hi, strategyType, singleSidedX: side === "token" },
        slippage: 10,
      });
      const sigs = [];
      for (const tx of Array.isArray(add) ? add : [add]) sigs.push(await sendAndConfirmTransaction(conn, tx, [wallet]));
      addTxs.push(...sigs);
      res.use = (res.use ?? 0n) + left;
      log("flip", `top-up leftover ${left} ${side} bins ${lo}..${hi}: ${sigs.join(", ")}`);
    } catch (e) {
      // The flip itself landed; a failed top-up only leaves that small rest in the wallet.
      log("flip_warn", `top-up leftover: ${e.message.split("\n")[0]}`);
      return;
    }
  }
}

/**
 * "🔁 Add ulang": put back what a failed flip left in the wallet (no withdraw). Uses the amount
 * recorded at the failure, capped by what the wallet holds now (bos may have sold some), and
 * keeps ~0.02 SOL free on the SOL side for fees.
 */
export async function readdClassic({ pool_address, position_address, strategy, resume, owner }) {
  const { StrategyType } = await getDLMM();
  const strategyType = { spot: StrategyType.Spot, curve: StrategyType.Curve, bid_ask: StrategyType.BidAsk }[strategy];
  if (strategyType === undefined) return { success: false, error: `Strategy tidak valid: ${strategy}` };
  if (process.env.DRY_RUN === "true") return { success: true, dry_run: true, plan: { binIds: [] } };
  const wallet = owner || getWallet();
  const conn = getPinnedConnection();
  const addTxs = [];
  try {
    const side = resume.side;
    const have = await sideBalance(conn, wallet.publicKey, { side, mint: resume.mint });
    const free = side === "sol" ? have - 20_000_000n : have;
    let amount = BigInt(resume.amount);
    if (amount > free) amount = free;
    if (amount <= 0n) throw new Error(`${side === "token" ? "Token" : "SOL"} hasil withdraw sudah tidak ada di wallet`);
    const res = await addBackClassic({ conn, wallet, pool_address, positionPubKey: new PublicKey(position_address), side, strategy, strategyType, amount, fromBinId: resume.fromBinId, toBinId: resume.toBinId, addTxs, baseline: have - amount, mint: resume.mint });
    return { success: true, readd: true, plan: { binIds: [] }, activeBin: res.active, range: [res.lo, res.hi], amountRaw: res.use, remove_txs: [], add_txs: addTxs };
  } catch (e) {
    log("flip_error", `readd: ${e.message}`);
    return { success: false, error: e.message, partial: addTxs.length === 0, resume, remove_txs: [], add_txs: addTxs, position_missing: /not found|Account does not exist|discriminator/i.test(e.message) };
  }
}

// ─── Reposition (close, then reopen around the current price) ─────

/**
 * Classic DLMM bin range for a reposition: same number of bins, next to the active bin.
 * side "y" (only SOL left, price went above): bins up to active - 1... like a fresh SOL deploy,
 * which ends at the active bin. side "x" (only token, price went below): from active + 1 up.
 */
export function classicRepositionBins({ active, bins, side }) {
  const n = Math.max(1, Math.round(bins));
  return side === "x" ? { min: active + 1, max: active + n } : { min: active - n + 1, max: active };
}

/**
 * Reposition a classic position: full exit (remove + claim + close), then reopen with what
 * came out, same bin count and strategy, on the side the price left it on. One pinned
 * connection with a slot floor, so the reopen reads the balance after the close.
 */
export async function repositionClassic({ position_address, pool_address, strategy, pool_name, bins: binsOverride, amount_raw: wantRaw = null, amount_pct: pct = null }) {
  const { StrategyType } = await getDLMM();
  const strat = { spot: "spot", curve: "curve", bid_ask: "bid_ask" }[strategy] || "spot";
  const strategyType = { spot: StrategyType.Spot, curve: StrategyType.Curve, bid_ask: StrategyType.BidAsk }[strat];
  pool_address = normalizeMint(pool_address);
  const conn = getPinnedConnection();
  let pool, pos;
  try {
    pool = await poolOn(conn, pool_address);
    pos = await pool.getPosition(new PublicKey(position_address));
  } catch (e) {
    return { success: false, error: e.message, position_missing: /not found|Account does not exist|discriminator/i.test(e.message) };
  }
  const data = pos.positionData;
  const lower = data?.lowerBinId, upper = data?.upperBinId;
  if (!Number.isFinite(lower) || !Number.isFinite(upper)) return { success: false, error: "Range posisi tidak terbaca." };
  const active = (await pool.getActiveBin()).binId;
  const side = active > upper ? "y" : active < lower ? "x" : null;
  if (!side) return { success: false, error: "Posisi masih in range, tidak perlu reposition." };
  // Width: the old range unless bos picked another one on the confirm screen (max 1400 bins/position).
  const bins = Number(binsOverride) > 0 ? Math.min(1400, Math.round(Number(binsOverride))) : upper - lower + 1;
  // Quote = token Y (SOL, USDC, ...). Native SOL is measured in lamports; any other quote by its token balance.
  const mintY = pool.lbPair.tokenYMint;
  const quoteSol = mintY.toString() === "So11111111111111111111111111111111111111112";
  const want = wantRaw == null ? null : BigInt(wantRaw);
  const plan = { kind: "dlmm", side, bins, strategy: strat, old_range: [lower, upper], quote_sol: quoteSol, amount_raw: want, amount_pct: pct };
  if (process.env.DRY_RUN === "true") return { success: true, dry_run: true, plan };

  const wallet = getWallet();
  const me = wallet.publicKey;
  const mintX = pool.lbPair.tokenXMint;
  const tokenOf = (mint) => async () => {
    const r = await conn.getTokenAccountsByOwner(me, { mint }, "confirmed");
    return r.value.reduce((t, a) => t + a.account.data.readBigUInt64LE(64), 0n);
  };
  const tokenX = tokenOf(mintX), tokenY = tokenOf(mintY);
  const lamports = async () => BigInt(await conn.getBalance(me, "confirmed"));
  const readSide = side === "x" ? tokenX : quoteSol ? lamports : tokenY;
  const before = await readSide();
  if (!quoteSol && side === "y" && (await lamports()) < 100_000_000n) {
    return { success: false, error: "SOL di wallet kurang dari 0.1 buat sewa posisi baru + fee. Isi SOL dulu, posisi belum disentuh.", plan };
  }
  const close = await closePosition({ position_address, pool_address, conn });
  if (!close.success) return { success: false, error: `Exit gagal: ${close.error}`, plan };
  const nowSide = await readSide();
  const got = nowSide - before;
  // Free to spend: SOL keeps ~0.1 for position + bin rent and fees; tokens may use the whole balance.
  const free = side === "y" && quoteSol ? (await lamports()) - 100_000_000n : nowSide;
  const pick = repositionAmount({ got, want, free, pct, fmt: (v) => (side === "y" && quoteSol ? `${Number(v) / 1e9} SOL` : String(v)) });
  if (pick.error) {
    return { success: false, partial: true, error: `Posisi lama sudah ditutup, tapi ${pick.error}. Aset ada di wallet.`, close_txs: close.txs, plan };
  }
  const amount = pick.amount;
  if (amount <= 0n) {
    return { success: false, partial: true, error: "Posisi lama sudah ditutup, tapi saldo hasil exit tidak terbaca. Aset ada di wallet.", close_txs: close.txs, plan };
  }

  try {
    const fresh = await poolOn(conn, pool_address);
    const act = (await fresh.getActiveBin()).binId;
    const r = classicRepositionBins({ active: act, bins, side });
    await assertRangeDoesNotRequireBinArrayInitialization(fresh, r.min, r.max);
    const newPos = Keypair.generate();
    const txs = [];
    const totalXAmount = new BN(side === "x" ? amount.toString() : "0");
    const totalYAmount = new BN(side === "y" ? amount.toString() : "0");
    const strategyArg = { minBinId: r.min, maxBinId: r.max, strategyType, singleSidedX: side === "x" };
    const uncertain = (e) => {
      if (!/Simulation failed|simulation failed/.test(e?.message || "")) {
        e.uncertain = true;
        e.message = `${e.message}\nStatus transaksi belum pasti, posisi ${newPos.publicKey.toString()} mungkin sudah terbuka. Cek 📊 Positions.`;
      }
      return e;
    };
    if (bins <= 69) {
      const tx = await fresh.initializePositionAndAddLiquidityByStrategy({
        positionPubKey: newPos.publicKey, user: me, totalXAmount, totalYAmount, strategy: strategyArg, slippage: 1000,
      });
      try {
        txs.push(await sendAndConfirmTransaction(conn, tx, [wallet, newPos]));
      } catch (e) {
        throw uncertain(e);
      }
    } else {
      // Wide range: same path as a wide deploy (create empty, then chunked adds).
      const created = await fresh.createExtendedEmptyPosition(r.min, r.max, newPos.publicKey, me);
      const createTxs = Array.isArray(created) ? created : [created];
      for (let i = 0; i < createTxs.length; i++) {
        try {
          txs.push(await sendAndConfirmTransaction(conn, createTxs[i], i === 0 ? [wallet, newPos] : [wallet]));
        } catch (e) {
          throw i > 0 ? Object.assign(e, { uncertain: true, message: `${e.message}\nPosisi ${newPos.publicKey.toString()} sudah terbuka sebagian. Cek 📊 Positions.` }) : uncertain(e);
        }
      }
      let added = 0;
      try {
        const createSlot = await slotOf(conn, txs.at(-1));
        await waitForOwner(conn, newPos.publicKey, fresh.program.programId);
        const adds = await fresh.addLiquidityByStrategyChunkable({
          positionPubKey: newPos.publicKey, user: me, totalXAmount, totalYAmount, strategy: strategyArg, slippage: 10,
        });
        for (const t of Array.isArray(adds) ? adds : [adds]) {
          txs.push(await sendRetryVisible(conn, t, [wallet], { minContextSlot: createSlot }));
          added++;
        }
      } catch (addErr) {
        if (added === 0) {
          // Empty position: close it right away (rent back), funds stay in the wallet.
          try {
            const p2 = await poolOn(conn, pool_address);
            const closeTx = await p2.closePositionIfEmpty({ owner: me, position: await p2.getPosition(newPos.publicKey) });
            await sendAndConfirmTransaction(conn, closeTx, [wallet]);
            addErr.message = `${addErr.message}\nPosisi baru yang kosong sudah ditutup otomatis.`;
          } catch (ce) {
            addErr.uncertain = true;
            addErr.message = `${addErr.message}\nPosisi baru ${newPos.publicKey.toString()} kosong dan gagal ditutup. Cek 📊 Positions.`;
          }
        } else {
          addErr.uncertain = true;
          addErr.message = `${addErr.message}\nPosisi baru ${newPos.publicKey.toString()} terisi sebagian. Cek 📊 Positions.`;
        }
        throw addErr;
      }
    }
    log("reposition", `${position_address.slice(0, 8)} -> ${newPos.publicKey.toString().slice(0, 8)} side ${side} ${strat} bins ${r.min}..${r.max}`);
    return {
      success: true, kind: "dlmm", plan, side, strategy: strat, amount_raw: amount, close_txs: close.txs,
      position: newPos.publicKey.toString(),
      deploy: { position: newPos.publicKey.toString(), pool: pool_address, pool_name, txs, bin_range: { min: r.min, max: r.max, active: act } },
    };
  } catch (e) {
    log("reposition_error", `close ok, deploy gagal: ${e.message}`);
    return { success: false, partial: !e.uncertain, uncertain: !!e.uncertain, error: e.message, close_txs: close.txs, plan };
  }
}
