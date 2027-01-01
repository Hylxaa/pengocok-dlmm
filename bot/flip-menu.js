// 🔁 Withdraw & Add on a position: menu with manual Token / SOL and Auto.
import { sendMessage, sendHtmlWithButtons, editHtmlWithButtons } from "../telegram.js";
import { withdrawAndAdd, planWithdrawAdd, getActiveBin, readdClassic } from "../engine/dlmm.js";
import { withdrawAndAddPro, planWithdrawAddPro, getActiveColumnPro, poolKind, readdPro } from "../engine/dlmmPro.js";
import { activeAddress, getKeypairFor } from "../wallets.js";
import { getResume, saveResume, clearResume } from "./flip-resume.js";
import { getAutoCfg, setAutoCfg, removeAutoCfg, listEnabled, sidesFor, shouldFlip, moveSteps, priceMovePct, BIN_MOVE_CHOICES, MOVE_PCT_CHOICES } from "../auto-flip.js";
import { findPosition, updatedAt } from "./positions.js";
import { txLine, strategyLabel } from "./format.js";
import { strategyChoices, resolveStrategy, codeOf, chunk } from "./custom-strat.js";
import { log } from "../logger.js";

// Strategy buttons carry a short code (built-in code or custom id); resolve to the stored key.
const STRATS = new Proxy({}, { get: (_, code) => resolveStrategy(String(code)) });
const STRAT_CODE = new Proxy({}, { get: (_, key) => codeOf(String(key)) || String(key) });
const STRAT_LABEL = new Proxy({}, { get: (_, key) => strategyLabel(String(key)) });
/** Wave and custom mixes exist only on DLMM Pro (Meteora web: spot, curve, bidAsk, wave + custom). */
const stratList = (kind) => strategyChoices(kind).map((c) => c.key);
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
  dlmm: { plan: planWithdrawAdd, flip: withdrawAndAdd, active: getActiveBin, readd: readdClassic },
  pro: { plan: planWithdrawAddPro, flip: withdrawAndAddPro, active: getActiveColumnPro, readd: readdPro },
};
const engineOf = (kind) => ENGINE[kind === "pro" ? "pro" : "dlmm"];
const unitOf = (kind) => (kind === "pro" ? "range" : "bin");

// ─── Withdraw & Add menu (one button on the position detail) ─────

export function withdrawAddView(addr) {
  return {
    text: "<b>🔁 Withdraw &amp; Add</b>\nPilih aset yang dipindah, atau nyalakan Auto.",
    rows: [
      [{ text: "Withdraw & Add 100% (Token)", callback_data: `flip:p:t:${addr}` }],
      [{ text: "Withdraw & Add 100% (SOL)", callback_data: `flip:p:s:${addr}` }],
      [{ text: "Auto Withdraw & Add", callback_data: `fa:v:${addr}` }],
      [{ text: "‹ Back", callback_data: `pos:v:${addr}` }],
    ],
  };
}

const showWithdrawAdd = async (msg, addr) => {
  const v = withdrawAddView(addr);
  return editHtmlWithButtons(v.text, msg.messageId, v.rows);
};

// ─── Manual: pick strategy → confirm → run ───────────────────────

export function strategyView(side, addr, kind = "dlmm") {
  const s = SIDE_CODE[side];
  return {
    text: `<b>Withdraw &amp; Add (${side === "token" ? "TOKEN" : "SOL"})</b> · choose a strategy`,
    rows: [
      ...chunk(stratList(kind).map((k) => ({ text: STRAT_LABEL[k], callback_data: `flip:c:${s}:${STRAT_CODE[k]}:${addr}` }))),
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

/** Result of a flip as HTML (names and errors escaped, tx as short links). */
export function resultText(name, side, strategy, res) {
  const pro = res.kind === "pro" || res.plan?.kind === "pro";
  if (res.dry_run) return `🧪 DRY RUN · Withdraw &amp; Add ${side === "token" ? "token" : "SOL"} → ${STRAT_LABEL[strategy]} tidak dikirim (${res.plan.binIds.length} ${pro ? "range" : "bin"}).`;
  if (res.skipped) return `ℹ️ ${esc(res.reason)}`;
  if (!res.success) {
    return res.partial
      ? [`⚠️ Withdraw berhasil tapi add gagal: ${esc(res.error)}`, `Aset ${side === "token" ? "token" : "SOL"} ada di wallet, posisi tetap terbuka.`, txLine(res.remove_txs)].filter(Boolean).join("\n")
      : `❌ Withdraw &amp; Add gagal: ${esc(res.error)}`;
  }
  return [
    `✅ Withdraw &amp; Add · ${esc(name)}`,
    pro
      ? `${side === "token" ? "Token" : "SOL"} → ${STRAT_LABEL[strategy]} · ticks ${res.range[0]} … ${res.range[1]} (${res.ranges} range)`
      : `${side === "token" ? "Token" : "SOL"} → ${STRAT_LABEL[strategy]} · bins ${res.range[0]} … ${res.range[1]}`,
    pro ? `Tick aktif: ${res.activeTick}` : `Bin aktif: ${res.activeBin}`,
    txLine([...res.remove_txs, ...res.add_txs]),
  ].filter(Boolean).join("\n");
}

// ─── 🔁 Add ulang (after "Withdraw berhasil tapi add gagal") ──────────

/** Buttons under a half-done flip: Add ulang can be tapped again and again until it lands. */
export const readdRows = (addr) => [
  [{ text: "🔁 Add ulang", callback_data: `flip:r:${addr}` }],
  [{ text: "📊 Lihat posisi", callback_data: `pos:r:${addr}` }],
];

/** Remember what a failed add left in the wallet. Returns true when a resume was recorded. */
function rememberPartial(addr, res, info) {
  if (!res?.partial || !res.resume) return false;
  saveResume(addr, { ...info, resume: res.resume });
  return true;
}

async function runReadd(msg, addr) {
  const rec = getResume(addr);
  if (!rec) return sendHtmlWithButtons("ℹ️ Tidak ada yang perlu di-add ulang untuk posisi ini (sudah masuk, atau data sudah dihapus).", [[{ text: "📊 Lihat posisi", callback_data: `pos:r:${addr}` }]]);
  if (busy.has(addr)) return sendMessage("⏳ Add ulang posisi ini masih berjalan, tunggu sebentar.");
  const owner = getKeypairFor(rec.wallet);
  if (!owner) return sendMessage("❌ Wallet posisi ini sudah dihapus dari bot.");
  busy.add(addr);
  try {
    if (msg?.messageId) await editHtmlWithButtons("⏳ Add ulang berjalan…", msg.messageId, []).catch(() => null);
    const res = await engineOf(rec.kind).readd({ pool_address: rec.pool, position_address: addr, strategy: rec.strategy, resume: rec.resume, owner });
    if (res.success) {
      clearResume(addr);
      const cfg = getAutoCfg(addr);
      // Auto was switched off only because of this half-done flip: switch it back on.
      const reAuto = rec.auto && cfg.wallet;
      if (cfg.enabled || reAuto) setAutoCfg(addr, { enabled: true, anchors: { ...(cfg.anchors || {}), [rec.side]: res.activeBin }, lastErrorAt: 0 });
      const text = resultText(rec.name, rec.side, rec.strategy, res).replace(/^✅ Withdraw &amp; Add/, "<b>✅ Add ulang berhasil</b>") + (reAuto ? "\nAuto Withdraw &amp; Add nyala lagi." : "");
      return sendHtmlWithButtons(text, [[{ text: "📊 Lihat posisi", callback_data: `pos:r:${addr}` }]]);
    }
    if (res.position_missing) {
      clearResume(addr);
      return sendHtmlWithButtons(`ℹ️ Posisi ${esc(rec.name)} sudah tertutup. Aset tetap di wallet.`, [[{ text: "📊 Positions", callback_data: "pos" }]]);
    }
    if (/sudah tidak ada di wallet/.test(res.error || "")) clearResume(addr);
    const again = getResume(addr);
    return sendHtmlWithButtons(`❌ Add ulang gagal: ${esc(res.error)}${again ? "\nAset masih di wallet, tap 🔁 Add ulang lagi." : ""}`, again ? readdRows(addr) : [[{ text: "📊 Lihat posisi", callback_data: `pos:r:${addr}` }]]);
  } finally {
    busy.delete(addr);
  }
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
    if (res.success && !res.skipped) clearResume(addr);
    const resumable = rememberPartial(addr, res, { pool: p.pool, kind: p.kind === "pro" ? "pro" : "dlmm", side, strategy, wallet: activeAddress(), name: nameOf(p) });
    return sendHtmlWithButtons(resultText(nameOf(p), side, strategy, res).replace(/^(✅ Withdraw &amp; Add)/, "<b>$1</b>"),
      resumable ? readdRows(addr) : [[{ text: "📊 Lihat posisi", callback_data: `pos:r:${addr}` }]]);
  } finally {
    busy.delete(addr);
  }
}

// ─── Auto ────────────────────────────────────────────────────────

export function autoView(addr, cfg = getAutoCfg(addr), kind = cfg.kind, spacing = null) {
  const tick = (on, label) => (on ? `✓ ${label}` : label);
  const pro = kind === "pro";
  const lines = [
    "<b>Auto Withdraw &amp; Add</b>",
    HEAVY,
    "",
    `Status · ${cfg.enabled ? "On" : "Off"}`,
  ];
  if (cfg.enabled && cfg.anchors) {
    for (const side of sidesFor(cfg.asset)) {
      const a = cfg.anchors[side];
      if (!Number.isFinite(a)) continue;
      const label = side === "token" ? "Token" : "SOL";
      if (pro && spacing > 0) {
        // Column numbers mean nothing to the user: show the price move left to the next flip.
        const steps = moveSteps({ ...cfg, kind: "pro" }, side, spacing);
        const at = side === "token" ? a - steps : a + steps;
        lines.push(`${label} · next flip when price ${side === "token" ? "drops" : "rises"} ${Math.abs(priceMovePct(at - a, spacing)).toFixed(1)}% from the last flip`);
      } else if (!pro) {
        const next = side === "token" ? a - cfg.binMove : a + cfg.binMove;
        lines.push(`${label} · last flip bin ${a} · next flip at ${next}`);
      }
    }
  }
  lines.push("", pro
    ? "Choose the asset, strategy and price movement for this position."
    : "Choose the asset, strategy and bin movement for this position.");
  return {
    text: lines.join("\n"),
    rows: [
      ["token", "sol", "both"].map((a) => ({ text: tick(cfg.asset === a, a === "token" ? "Token" : a === "sol" ? "SOL" : "Both"), callback_data: `fa:a:${a}:${addr}` })),
      ...chunk(stratList(kind).map((s) => ({ text: tick(cfg.strategy === s, STRAT_LABEL[s]), callback_data: `fa:s:${STRAT_CODE[s]}:${addr}` }))),
      [pro
        ? { text: `Price movement · ${cfg.movePct}%`, callback_data: `fa:pm:${addr}` }
        : { text: `Bin movement · ${cfg.binMove}`, callback_data: `fa:b:${addr}` }],
      [{ text: cfg.enabled ? "Disable" : "Enable", callback_data: `fa:${cfg.enabled ? "off" : "on"}:${addr}` }],
      [{ text: "‹ Back", callback_data: `flip:m:${addr}` }],
    ],
  };
}

/** Kind of a position: stored once Auto is on, else looked up from the wallet scan. */
async function kindOf(addr, cfg = getAutoCfg(addr)) {
  if (cfg.kind) return cfg.kind;
  return (await findPosition(addr).catch(() => null))?.kind === "pro" ? "pro" : "dlmm";
}

const showAuto = async (msg, addr) => {
  const cfg = getAutoCfg(addr);
  const kind = await kindOf(addr, cfg);
  let spacing = null;
  if (kind === "pro" && cfg.enabled && cfg.pool) {
    spacing = (await getActiveColumnPro({ pool_address: cfg.pool }).catch(() => null))?.spacing ?? null;
  }
  const v = autoView(addr, cfg, kind, spacing);
  return editHtmlWithButtons(v.text, msg.messageId, v.rows);
};

async function currentBin(addr) {
  const p = await findPosition(addr);
  if (!p) return null;
  // Engine from the pool's on-chain owner, not from the cached list (a stale or partial scan
  // could miss the "pro" flag and run Pro on the classic engine, which never sees its price).
  const kind = await poolKind(p.pool);
  const ab = await engineOf(kind).active({ pool_address: p.pool });
  return { p, kind, bin: ab.binId };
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
  if (STRATS[st]) setAutoCfg(addr, { strategy: STRATS[st] });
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

/** DLMM Pro: price movement picker (%), shown with the real column math of the pool. */
async function onPctPicker(msg, addr) {
  const cfg = getAutoCfg(addr);
  const p = cfg.pool ? null : await findPosition(addr).catch(() => null);
  const pool = cfg.pool || p?.pool;
  const spacing = pool ? (await getActiveColumnPro({ pool_address: pool }).catch(() => null))?.spacing : null;
  const row = (vals) => vals.map((n) => ({ text: n === cfg.movePct ? `✓ ${n}%` : `${n}%`, callback_data: `fa:pv:${n}:${addr}` }));
  const col = spacing ? `\nHarga pool ini naik-turun per ${priceMovePct(1, spacing).toFixed(2)}%, jadi angkanya dibulatkan ke langkah terdekat.` : "";
  return editHtmlWithButtons(`<b>Price movement</b>\nFlip again only after price moves this much past the last flip.${col}`, msg.messageId, [
    row(MOVE_PCT_CHOICES.slice(0, 3)),
    row(MOVE_PCT_CHOICES.slice(3)),
    [{ text: "‹ Back", callback_data: `fa:v:${addr}` }],
  ]);
}

function onPctValue(msg, arg) {
  const { codes: [n], addr } = splitArg(arg);
  const v = Number(n);
  if (MOVE_PCT_CHOICES.includes(v)) setAutoCfg(addr, { movePct: v });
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
  setAutoCfg(addr, { enabled: true, anchors, wallet: activeAddress(), pool: cur.p.pool, name: nameOf(cur.p), kind: cur.kind, lastErrorAt: 0 });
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
 * Classic: steps are bins (`binMove`). Pro: steps are tick-spacing columns, derived from
 * `movePct` and the pool's spacing that comes back with the active column.
 */
export async function runAutoFlips({ notify = sendHtmlWithButtons, flip, activeBinOf, keypairFor = getKeypairFor } = {}) {
  for (const cfg of listEnabled()) {
    const addr = cfg.position;
    if (busy.has(addr)) continue;
    const owner = keypairFor(cfg.wallet);
    if (!owner) continue; // wallet removed from the bot: keep config, do nothing
    if (!cfg.kind && !activeBinOf) {
      // Config saved before kind was stored: settle it from the chain once.
      try {
        cfg.kind = await poolKind(cfg.pool);
        setAutoCfg(addr, { kind: cfg.kind });
      } catch (e) {
        log("autoflip_warn", `${addr.slice(0, 8)} pool kind: ${e.message}`);
        continue;
      }
    }
    const eng = engineOf(cfg.kind);
    const doFlip = flip || eng.flip;
    const activeOf = activeBinOf || eng.active;
    let bin, spacing;
    try {
      ({ binId: bin, spacing } = await activeOf({ pool_address: cfg.pool }));
    } catch (e) {
      log("autoflip_warn", `${addr.slice(0, 8)} active bin: ${e.message}`);
      continue;
    }
    for (const side of sidesFor(cfg.asset)) {
      const anchor = cfg.anchors?.[side];
      if (!shouldFlip({ side, activeBin: bin, anchor, binMove: moveSteps(cfg, side, spacing) })) continue;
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
          await notify(`${head}\n${resultText(cfg.name, side, cfg.strategy, res).split("\n").slice(1).join("\n")}`,
            [[{ text: "📊 Lihat posisi", callback_data: `pos:r:${addr}` }, { text: "📊 Positions", callback_data: "pos" }]]);
        }
        continue;
      }
      if (res.partial) {
        // Assets left in the wallet: stop auto so it never retries a half-done flip.
        setAutoCfg(addr, { enabled: false });
        const resumable = rememberPartial(addr, res, { pool: cfg.pool, kind: cfg.kind === "pro" ? "pro" : "dlmm", side, strategy: cfg.strategy, wallet: cfg.wallet, name: cfg.name, auto: true });
        await notify(`⚠️ <b>Auto Withdraw &amp; Add dimatikan</b> · ${esc(cfg.name)}\n${resultText(cfg.name, side, cfg.strategy, res)}${resumable ? "\nTap 🔁 Add ulang buat pasang lagi (Auto nyalain lagi setelahnya)." : ""}`,
          resumable ? readdRows(addr) : []);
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
    { prefix: "flip:m", fn: showWithdrawAdd },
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
    { prefix: "flip:r", fn: runReadd },
    { prefix: "fa:v", fn: showAuto },
    { prefix: "fa:a", fn: onAsset },
    { prefix: "fa:s", fn: onStrategy },
    { prefix: "fa:b", fn: onBinPicker },
    { prefix: "fa:bv", fn: onBinValue },
    { prefix: "fa:pm", fn: onPctPicker },
    { prefix: "fa:pv", fn: onPctValue },
    { prefix: "fa:on", fn: onEnable },
    { prefix: "fa:off", fn: onDisable },
  );
}
