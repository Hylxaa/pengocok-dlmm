// "More" menu on a position: manual Withdraw & Add (Token / SOL) and Auto Withdraw & Add.
import { sendMessage, sendHtmlWithButtons, editHtmlWithButtons } from "../telegram.js";
import { withdrawAndAdd, planWithdrawAdd, getActiveBin } from "../engine/dlmm.js";
import { withdrawAndAddPro, planWithdrawAddPro, getActiveColumnPro } from "../engine/dlmmPro.js";
import { activeAddress, getKeypairFor } from "../wallets.js";
import { getAutoCfg, setAutoCfg, removeAutoCfg, listEnabled, sidesFor, shouldFlip, BIN_MOVE_CHOICES } from "../auto-flip.js";
import { findPosition, updatedAt } from "./positions.js";
import { solscanTx } from "./format.js";
import { log } from "../logger.js";

const STRATS = { sp: "spot", cv: "curve", ba: "bid_ask", wv: "wave" };
const STRAT_CODE = { spot: "sp", curve: "cv", bid_ask: "ba", wave: "wv" };
const STRAT_LABEL = { spot: "Spot", curve: "Curve", bid_ask: "Bid-Ask", wave: "Wave" };
/** Wave exists only on DLMM Pro (Meteora web: spot, curve, bidAsk, wave). */
const stratList = (kind) => (kind === "pro" ? ["spot", "curve", "bid_ask", "wave"] : ["spot", "curve", "bid_ask"]);
const SIDE = { t: "token", s: "sol" };
const SIDE_CODE = { token: "t", sol: "s" };
const HEAVY = "━━━━━━━━━━━━━━━━━━━━";
const busy = new Set(); // positions with a flip in flight (manual or auto)

const esc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const nameOf = (p) => p.pool_name || p.pair || "Position";
const splitArg = (arg) => {
  const parts = String(arg || "").split(":");
  return { codes: parts.slice(0, -1), addr: parts.at(-1) };
};
// Classic DLMM vs DLMM Pro (tick pools): same flows, different engine.
const ENGINE = {
  dlmm: { plan: planWithdrawAdd, flip: withdrawAndAdd, active: getActiveBin },
  pro: { plan: planWithdrawAddPro, flip: withdrawAndAddPro, active: getActiveColumnPro },
};
const engineOf = (kind) => ENGINE[kind === "pro" ? "pro" : "dlmm"];
const unitOf = (kind) => (kind === "pro" ? "range" : "bin");

// ─── More ────────────────────────────────────────────────────────

export function moreView(addr, kind = "dlmm") {
  return {
    text: kind === "pro"
      ? "<b>More</b>\nWithdraw &amp; Add processes only ranges for the selected asset. Mixed ranges are cut at the current price; the active column is skipped and the overall range stays unchanged."
      : "<b>More</b>\nWithdraw &amp; Add processes only bins for the selected asset. Mixed bins and the active bin are skipped; the position and range stay unchanged.",
    rows: [
      [{ text: "Withdraw & Add 100% (Token)", callback_data: `flip:p:t:${addr}` }],
      [{ text: "Withdraw & Add 100% (SOL)", callback_data: `flip:p:s:${addr}` }],
      [{ text: "Auto Withdraw & Add", callback_data: `fa:v:${addr}` }],
      [{ text: "Back", callback_data: `pos:v:${addr}` }],
    ],
  };
}

const showMore = async (msg, addr) => {
  const p = await findPosition(addr).catch(() => null);
  const v = moreView(addr, p?.kind);
  return editHtmlWithButtons(v.text, msg.messageId, v.rows);
};

// ─── Manual: pick strategy → confirm → run ───────────────────────

export function strategyView(side, addr, kind = "dlmm") {
  const s = SIDE_CODE[side];
  return {
    text: `<b>Withdraw &amp; Add (${side === "token" ? "TOKEN" : "SOL"})</b> · choose a strategy`,
    rows: [
      stratList(kind).map((k) => ({ text: STRAT_LABEL[k], callback_data: `flip:c:${s}:${STRAT_CODE[k]}:${addr}` })),
      [{ text: "Back", callback_data: `flip:m:${addr}` }],
    ],
  };
}

export function confirmView(plan, strategy, addr, now = new Date()) {
  const isToken = plan.side === "token";
  const pro = plan.kind === "pro";
  const s = SIDE_CODE[plan.side];
  const lines = [
    `<b>Withdraw &amp; Add · ${isToken ? "token" : "sol"}-only 100%</b>`,
    `Strategy: ${STRAT_LABEL[strategy]}`,
    `Unchanged range: [${plan.lower} … ${plan.upper}]`,
    pro ? `Tick aktif: ${plan.activeTick}` : `Bin aktif: ${plan.activeBin}`,
    `Pool price: ${plan.price}`,
    pro
      ? `Range ${isToken ? "SOL" : "token"} dilewati, range campuran dipotong di harga sekarang. Assets are not sold. The position is not closed.`
      : `Bin ${isToken ? "SOL" : "token"}/campuran dilewati. Assets are not sold. The position is not closed.`,
  ];
  if (!plan.binIds.length) lines.push(`⚠️ Tidak ada ${unitOf(plan.kind)} ${isToken ? "token" : "SOL"}-only untuk diproses sekarang.`);
  lines.push(`🕒 <i>diperbarui ${updatedAt(now)}</i>`);
  const rows = [];
  if (plan.binIds.length) rows.push([{ text: "Confirm", callback_data: `flip:g:${s}:${STRAT_CODE[strategy]}:${addr}` }]);
  rows.push([
    { text: "Refresh price", callback_data: `flip:c:${s}:${STRAT_CODE[strategy]}:${addr}` },
    { text: "Cancel", callback_data: `flip:m:${addr}` },
  ]);
  return { text: lines.join("\n"), rows };
}

async function showConfirm(msg, arg) {
  const { codes: [s, st], addr } = splitArg(arg);
  const p = await findPosition(addr);
  if (!p) return sendMessage("Posisi tidak ditemukan. Buka 📊 Positions lagi.");
  let plan;
  try {
    plan = await engineOf(p.kind).plan({ pool_address: p.pool, position_address: addr, side: SIDE[s] });
  } catch (e) {
    return sendMessage(`❌ Gagal baca posisi: ${e.message}`);
  }
  const v = confirmView(plan, STRATS[st], addr);
  return editHtmlWithButtons(v.text, msg.messageId, v.rows);
}

function resultText(name, side, strategy, res) {
  const pro = res.kind === "pro" || res.plan?.kind === "pro";
  if (res.dry_run) return `🧪 DRY RUN · Withdraw & Add ${side === "token" ? "token" : "SOL"} → ${STRAT_LABEL[strategy]} tidak dikirim (${res.plan.binIds.length} ${pro ? "range" : "bin"}).`;
  if (res.skipped) return `ℹ️ ${res.reason}`;
  if (!res.success) {
    return res.partial
      ? `⚠️ Withdraw berhasil tapi add gagal: ${res.error}\nAset ${side === "token" ? "token" : "SOL"} ada di wallet, posisi tetap terbuka.\n${res.remove_txs.map(solscanTx).join("\n")}`
      : `❌ Withdraw & Add gagal: ${res.error}`;
  }
  return [
    `✅ Withdraw & Add · ${name}`,
    pro
      ? `${side === "token" ? "Token" : "SOL"} → ${STRAT_LABEL[strategy]} · ticks ${res.range[0]} … ${res.range[1]} (${res.ranges} range)`
      : `${side === "token" ? "Token" : "SOL"} → ${STRAT_LABEL[strategy]} · bins ${res.range[0]} … ${res.range[1]}`,
    pro ? `Tick aktif: ${res.activeTick}` : `Bin aktif: ${res.activeBin}`,
    ...[...res.remove_txs, ...res.add_txs].map(solscanTx),
  ].join("\n");
}

async function runManual(msg, arg) {
  const { codes: [s, st], addr } = splitArg(arg);
  const side = SIDE[s], strategy = STRATS[st];
  const p = await findPosition(addr);
  if (!p) return sendMessage("Posisi tidak ditemukan. Buka 📊 Positions lagi.");
  if (busy.has(addr)) return sendMessage("⏳ Withdraw & Add posisi ini masih berjalan.");
  busy.add(addr);
  try {
    await editHtmlWithButtons("⏳ Withdraw &amp; Add berjalan…", msg.messageId, []);
    const res = await engineOf(p.kind).flip({ pool_address: p.pool, position_address: addr, side, strategy });
    // A manual flip resets the auto anchor for that side so auto does not immediately re-flip.
    const cfg = getAutoCfg(addr);
    if (cfg.enabled && res.success && !res.skipped) {
      setAutoCfg(addr, { anchors: { ...(cfg.anchors || {}), [side]: res.activeBin ?? res.plan?.activeBin } });
    }
    return sendHtmlWithButtons(esc(resultText(nameOf(p), side, strategy, res)).replace(/^(✅ Withdraw &amp; Add)/, "<b>$1</b>"),
      [[{ text: "📊 Lihat posisi", callback_data: `pos:r:${addr}` }]]);
  } finally {
    busy.delete(addr);
  }
}

// ─── Auto ────────────────────────────────────────────────────────

export function autoView(addr, cfg = getAutoCfg(addr), kind = cfg.kind) {
  const tick = (on, label) => (on ? `✓ ${label}` : label);
  const lines = [
    "<b>Auto Withdraw &amp; Add</b>",
    HEAVY,
    "",
    `Status · ${cfg.enabled ? "On" : "Off"}`,
  ];
  if (cfg.enabled && cfg.anchors) {
    const unit = cfg.kind === "pro" ? "column" : "bin";
    for (const side of sidesFor(cfg.asset)) {
      const a = cfg.anchors[side];
      if (!Number.isFinite(a)) continue;
      const next = side === "token" ? a - cfg.binMove : a + cfg.binMove;
      lines.push(`${side === "token" ? "Token" : "SOL"} · last flip ${unit} ${a} · next flip at ${next}`);
    }
  }
  lines.push("", "Choose the asset, strategy and bin movement for this position.");
  return {
    text: lines.join("\n"),
    rows: [
      ["token", "sol", "both"].map((a) => ({ text: tick(cfg.asset === a, a === "token" ? "Token" : a === "sol" ? "SOL" : "Both"), callback_data: `fa:a:${a}:${addr}` })),
      stratList(kind).map((s) => ({ text: tick(cfg.strategy === s, STRAT_LABEL[s]), callback_data: `fa:s:${STRAT_CODE[s]}:${addr}` })),
      [{ text: `Bin movement · ${cfg.binMove}`, callback_data: `fa:b:${addr}` }],
      [{ text: cfg.enabled ? "Disable" : "Enable", callback_data: `fa:${cfg.enabled ? "off" : "on"}:${addr}` }],
      [{ text: "‹ Back to More", callback_data: `flip:m:${addr}` }],
    ],
  };
}

const showAuto = async (msg, addr) => {
  // kind is stored only once Auto is enabled; look it up so Pro shows Wave before that too.
  const cfg = getAutoCfg(addr);
  const kind = cfg.kind || (await findPosition(addr).catch(() => null))?.kind;
  const v = autoView(addr, cfg, kind);
  return editHtmlWithButtons(v.text, msg.messageId, v.rows);
};

async function currentBin(addr) {
  const p = await findPosition(addr);
  if (!p) return null;
  const ab = await engineOf(p.kind).active({ pool_address: p.pool });
  return { p, bin: ab.binId };
}

async function onAsset(msg, arg) {
  const { codes: [asset], addr } = splitArg(arg);
  const cfg = getAutoCfg(addr);
  const patch = { asset };
  if (cfg.enabled) {
    // New side joining while on: start its anchor at the current bin.
    const cur = await currentBin(addr);
    const anchors = { ...(cfg.anchors || {}) };
    for (const side of sidesFor(asset)) if (!Number.isFinite(anchors[side]) && cur) anchors[side] = cur.bin;
    patch.anchors = anchors;
  }
  setAutoCfg(addr, patch);
  return showAuto(msg, addr);
}

function onStrategy(msg, arg) {
  const { codes: [st], addr } = splitArg(arg);
  setAutoCfg(addr, { strategy: STRATS[st] });
  return showAuto(msg, addr);
}

function onBinPicker(msg, addr) {
  const cfg = getAutoCfg(addr);
  const row = (vals) => vals.map((n) => ({ text: n === cfg.binMove ? `✓ ${n}` : String(n), callback_data: `fa:bv:${n}:${addr}` }));
  return editHtmlWithButtons("<b>Bin movement</b>\nFlip again only after price moves this many bins past the last flip bin.", msg.messageId, [
    row(BIN_MOVE_CHOICES.slice(0, 3)),
    row(BIN_MOVE_CHOICES.slice(3)),
    [{ text: "‹ Back", callback_data: `fa:v:${addr}` }],
  ]);
}

function onBinValue(msg, arg) {
  const { codes: [n], addr } = splitArg(arg);
  const v = Number(n);
  if (BIN_MOVE_CHOICES.includes(v)) setAutoCfg(addr, { binMove: v });
  return showAuto(msg, addr);
}

async function onEnable(msg, addr) {
  let cur;
  try {
    cur = await currentBin(addr);
  } catch (e) {
    return sendMessage(`❌ Gagal baca harga pool: ${e.message}`);
  }
  if (!cur) return sendMessage("Posisi tidak ditemukan. Buka 📊 Positions lagi.");
  const cfg = getAutoCfg(addr);
  const anchors = {};
  for (const side of sidesFor(cfg.asset)) anchors[side] = cur.bin;
  setAutoCfg(addr, { enabled: true, anchors, wallet: activeAddress(), pool: cur.p.pool, name: nameOf(cur.p), kind: cur.p.kind === "pro" ? "pro" : "dlmm", lastErrorAt: 0 });
  return showAuto(msg, addr);
}

function onDisable(msg, addr) {
  setAutoCfg(addr, { enabled: false });
  return showAuto(msg, addr);
}

// ─── Auto runner ─────────────────────────────────────────────────

const ERROR_NOTIFY_MS = 10 * 60 * 1000;

/**
 * One pass over every enabled position. Exported for tests. `flip`/`activeBinOf` override
 * both engines; by default each position uses its own engine (classic or Pro).
 * For Pro the "bin" is the tick-spacing column (tick / spacing), so Bin movement keeps
 * the same meaning: N steps of the pool's price grid past the last flip.
 */
export async function runAutoFlips({ notify = sendHtmlWithButtons, flip, activeBinOf, keypairFor = getKeypairFor } = {}) {
  for (const cfg of listEnabled()) {
    const addr = cfg.position;
    if (busy.has(addr)) continue;
    const owner = keypairFor(cfg.wallet);
    if (!owner) continue; // wallet removed from the bot: keep config, do nothing
    const eng = engineOf(cfg.kind);
    const doFlip = flip || eng.flip;
    const activeOf = activeBinOf || eng.active;
    let bin;
    try {
      bin = (await activeOf({ pool_address: cfg.pool })).binId;
    } catch (e) {
      log("autoflip_warn", `${addr.slice(0, 8)} active bin: ${e.message}`);
      continue;
    }
    for (const side of sidesFor(cfg.asset)) {
      const anchor = cfg.anchors?.[side];
      if (!shouldFlip({ side, activeBin: bin, anchor, binMove: cfg.binMove })) continue;
      busy.add(addr);
      let res;
      try {
        res = await doFlip({ pool_address: cfg.pool, position_address: addr, side, strategy: cfg.strategy, owner });
      } finally {
        busy.delete(addr);
      }
      const fresh = getAutoCfg(addr);
      if (res.position_missing) {
        removeAutoCfg(addr);
        await notify(`ℹ️ Auto Withdraw &amp; Add dimatikan: posisi ${esc(cfg.name)} sudah tertutup.`, []);
        break;
      }
      if (res.success) {
        // Anchor moves to where this flip happened, even when nothing needed flipping.
        setAutoCfg(addr, { anchors: { ...(fresh.anchors || {}), [side]: res.activeBin ?? res.plan?.activeBin ?? bin }, lastErrorAt: 0 });
        if (!res.skipped) {
          const head = `🔄 <b>Auto Withdraw &amp; Add</b> · ${esc(cfg.name)}`;
          await notify(`${head}\n${esc(resultText(cfg.name, side, cfg.strategy, res)).split("\n").slice(1).join("\n")}`,
            [[{ text: "📊 Lihat posisi", callback_data: `pos:r:${addr}` }]]);
        }
        continue;
      }
      if (res.partial) {
        // Assets left in the wallet: stop auto so it never retries a half-done flip.
        setAutoCfg(addr, { enabled: false });
        await notify(`⚠️ <b>Auto Withdraw &amp; Add dimatikan</b> · ${esc(cfg.name)}\n${esc(resultText(cfg.name, side, cfg.strategy, res))}`, []);
        break;
      }
      if (Date.now() - (fresh.lastErrorAt || 0) > ERROR_NOTIFY_MS) {
        setAutoCfg(addr, { lastErrorAt: Date.now() });
        await notify(`❌ Auto Withdraw &amp; Add gagal · ${esc(cfg.name)}\n${esc(res.error)}\nAkan dicoba lagi otomatis.`, []);
      }
    }
  }
}

export function startAutoFlipLoop(intervalMs = 30_000) {
  let running = false;
  return setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await runAutoFlips();
    } catch (e) {
      log("autoflip_error", e.message);
    } finally {
      running = false;
    }
  }, intervalMs);
}

export function registerFlipFlow({ callbackHandlers }) {
  callbackHandlers.push(
    { prefix: "flip:m", fn: showMore },
    {
      prefix: "flip:p",
      fn: async (msg, arg) => {
        const { codes: [s], addr } = splitArg(arg);
        const p = await findPosition(addr).catch(() => null);
        const v = strategyView(SIDE[s], addr, p?.kind);
        return editHtmlWithButtons(v.text, msg.messageId, v.rows);
      },
    },
    { prefix: "flip:c", fn: showConfirm },
    { prefix: "flip:g", fn: runManual },
    { prefix: "fa:v", fn: showAuto },
    { prefix: "fa:a", fn: onAsset },
    { prefix: "fa:s", fn: onStrategy },
    { prefix: "fa:b", fn: onBinPicker },
    { prefix: "fa:bv", fn: onBinValue },
    { prefix: "fa:on", fn: onEnable },
    { prefix: "fa:off", fn: onDisable },
  );
}
