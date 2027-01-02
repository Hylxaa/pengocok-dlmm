// 📊 Positions: compact list + per-position detail card (opened by the bot or manually on Meteora).
import { sendMessage, sendMessageWithButtons, sendHtmlWithButtons, editHtmlWithButtons, sendPhoto, sendPhotoHtml, deleteMessage } from "../telegram.js";
import { renderPnlCard, durationSince, fetchCandles, priceAt } from "./pnl-card.js";
import { claimFees, closePosition, repositionClassic } from "../engine/dlmm.js";
import { claimFeesPro, closePositionPro, repositionPro } from "../engine/dlmmPro.js";
import { computePositions } from "../engine/pnl.js";
import { getWallet, getConnection, swapToken, normalizeMint, getWalletBalances } from "../engine/wallet.js";
import { PublicKey } from "@solana/web3.js";
import { loadPositions, removePosition, addPosition, addHistory, loadSettings, saveSettings } from "../store.js";
import { getSession, resetSession } from "./session.js";
import { fmtUsd, shortAddr, txLine, txLink, txSteps, solscanAccount, strategyLabel } from "./format.js";
import { strategyChoices, resolveStrategy, chunk, listCustom } from "./custom-strat.js";
import { log } from "../logger.js";
import { removeAutoCfg } from "../auto-flip.js";
import { forgetWatched } from "./close-watch.js";
import { detectStrategy } from "../engine/strategy.js";

const MENU_ROW = [{ text: "⬅️ Menu", callback_data: "menu" }];
const HEAVY = "━━━━━━━━━━━━━━━━━━━━";
// Thin solid rule, slightly shorter than the heavy one (matches the reference cards).
const THIN = "───────────────────";
const DOTTED = THIN;
const DASHED = THIN;
// U+FE0E forces the small text triangle; without it iOS draws the blue ▶️ button emoji.
const RIGHT = "▶\uFE0E";
const LEFT = "◀\uFE0E";
const BAR = 7;
const SOON = { tpsl: "TP / SL" };

const esc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const signedUsd = (v) => (num(v) < 0 ? "-" : "") + fmtUsd(Math.abs(num(v)));
const signedPct = (v, dp = 2) => `${num(v) < 0 ? "-" : num(v) > 0 ? "+" : ""}${Math.abs(num(v)).toFixed(dp)}%`;
const trimSol = (v, dp) => String(Number(num(v).toFixed(dp)));
const fixedSol = (v) => `${num(v) < 0 ? "-" : ""}${Math.abs(num(v)).toFixed(4)}`;

export function formatAge(minutes) {
  const m = Math.max(0, Math.floor(num(minutes)));
  if (m >= 1440) return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${m}m`;
}

export function updatedAt(now = new Date()) {
  return `${now.toLocaleTimeString("en-GB", { timeZone: "Asia/Jakarta", hour12: false })} WIB`;
}

// ─── Data ────────────────────────────────────────────────────────

// Merge on-chain PnL with the local store (name/strategy for bot-opened positions).
async function buildPositionList() {
  const wallet = getWallet().publicKey.toString();
  const t0 = Date.now();
  const pnl = await computePositions(wallet);
  const ms = Date.now() - t0;
  if (ms > 1500) log("positions_slow", `${ms} ms for ${(pnl.positions || []).length} position(s)`);
  const stored = loadPositions();
  const list = (pnl.positions || []).map((p) => {
    const meta = stored.find((s) => s.position === p.position) || {};
    return { ...meta, ...p };
  });
  getSession().data.posList = list;
  return list;
}

export async function findPosition(address, fresh = false) {
  const cached = getSession().data.posList;
  if (!fresh && cached) {
    const hit = cached.find((p) => p.position === address);
    if (hit) return hit;
  }
  return (await buildPositionList()).find((p) => p.position === address) || null;
}

const positionName = (p) => p.pool_name || p.pair || shortAddr(p.pool);
const valueUsd = (p) => num(p.total_value_true_usd ?? p.total_value_usd);
const pnlUsd = (p) => num(p.pnl_true_usd ?? p.pnl_usd);
const feesUsd = (p) => num(p.unclaimed_fees_true_usd ?? p.unclaimed_fees_usd);
const claimedUsd = (p) => num(p.collected_fees_true_usd ?? p.collected_fees_usd);
const isPrivate = () => Boolean(getSession().data.privateMode);
const money = (s) => (isPrivate() ? "•••" : s);

// ─── Unit: USD or SOL ────────────────────────────────────────────
// SOL view answers "am I up in SOL terms?": a position can be red in USD only because SOL
// itself dropped, or green in USD while it lost SOL to IL. PnL SOL = value + withdrawn +
// fees (all in SOL) − deposits in SOL at deposit time.

export const currentUnit = () => (loadSettings().pnlUnit === "sol" ? "sol" : "usd");
const valueSol = (p) => num(p.total_value_sol ?? (num(p.sol_price_usd) > 0 ? valueUsd(p) / num(p.sol_price_usd) : 0));
const pnlSol = (p) => num(p.pnl_sol);
const feesSol = (p) => num(p.unclaimed_fees_sol);
const claimedSol = (p) => num(p.collected_fees_sol ?? (num(p.sol_price_usd) > 0 ? claimedUsd(p) / num(p.sol_price_usd) : 0));
/** PnL % in SOL terms; derived from value and PnL when the engine did not provide it. */
export function pnlPctSol(p) {
  if (p.pnl_pct_sol != null && Number.isFinite(Number(p.pnl_pct_sol))) return num(p.pnl_pct_sol);
  const basis = valueSol(p) - pnlSol(p);
  return basis > 0 ? (pnlSol(p) / basis) * 100 : 0;
}
const solAmt = (v, dp = 4) => `${num(v) < 0 ? "-" : ""}${Math.abs(num(v)).toFixed(dp)} SOL`;
const signedSol = (v) => `${num(v) > 0 ? "+" : ""}${solAmt(v)}`;

/** Value / PnL / fees of one position in the chosen unit, plus the other unit for the ≈ line. */
export function unitView(p, unit) {
  if (unit === "sol") {
    return {
      value: solAmt(valueSol(p)), valueAlt: fmtUsd(valueUsd(p)),
      pnl: signedSol(pnlSol(p)), pnlRaw: pnlSol(p), pct: pnlPctSol(p), pnlAlt: signedUsd(pnlUsd(p)),
      fees: solAmt(feesSol(p)), feesAlt: fmtUsd(feesUsd(p)), claimed: solAmt(claimedSol(p)),
    };
  }
  return {
    // USD view keeps the exact format it always had.
    value: fmtUsd(valueUsd(p)), valueAlt: `${trimSol(valueSol(p), 2)} SOL`,
    pnl: signedUsd(pnlUsd(p)), pnlRaw: pnlUsd(p), pct: num(p.pnl_pct), pnlAlt: `${fixedSol(pnlSol(p))} SOL`,
    fees: fmtUsd(feesUsd(p)), feesAlt: `${fixedSol(feesSol(p))} SOL`, claimed: fmtUsd(claimedUsd(p)),
  };
}

// Shows the unit a tap switches TO: ◎ = SOL, $ = USD.
const unitButton = (unit, cb) => ({ text: unit === "sol" ? "$" : "◎", callback_data: cb });

// ─── List ────────────────────────────────────────────────────────

export function listText(list, now = new Date(), unit = currentUnit()) {
  const sol = unit === "sol";
  const oor = list.filter((p) => p.in_range === false).length;
  const totalValue = list.reduce((s, p) => s + (sol ? valueSol(p) : valueUsd(p)), 0);
  const totalFees = list.reduce((s, p) => s + (sol ? feesSol(p) : feesUsd(p)), 0);
  const totalPnl = list.reduce((s, p) => s + (sol ? pnlSol(p) : pnlUsd(p)), 0);
  const basis = totalValue - totalPnl;
  const totalPct = basis > 0 ? (totalPnl / basis) * 100 : 0;
  const amt = (v) => (sol ? solAmt(v) : fmtUsd(v));
  const lines = [
    `📊 <b>Positions</b> · ${list.length} terbuka${oor ? ` · 🔴 ${oor} OOR` : ""}${sol ? " · ◎ SOL" : ""}`,
    HEAVY,
    ` ├ 💵 Value · <b>${money(amt(totalValue))}</b>`,
    ` ├ 🧾 Fees · <b>${money(amt(totalFees))}</b>`,
    ` └ ${totalPnl < 0 ? "📉" : "📈"} <b>${money(sol ? signedSol(totalPnl) : signedUsd(totalPnl))}</b> (${signedPct(totalPct)})`,
    DOTTED,
  ];
  list.forEach((p, i) => {
    const u = unitView(p, unit);
    const arrow = u.pct < 0 ? "▼" : "▲";
    lines.push(
      `${p.in_range === false ? "🚨" : "🟢"} <b>${i + 1}. ${esc(positionName(p))}</b> · ${money(u.value)} · ${arrow} ${u.pct < 0 ? "-" : "+"}${Math.abs(Math.round(u.pct))}%`,
      `   🧾 ${money(u.fees)} · ⏱ ${formatAge(p.age_minutes)}`,
    );
  });
  lines.push(DOTTED, `🕐 <i>diperbarui ${updatedAt(now)}</i>`);
  return lines.join("\n");
}

export function listButtons(list, unit = currentUnit()) {
  const rows = list.map((p, i) => [{ text: `${i + 1}. ${positionName(p)}`, callback_data: `pos:v:${p.position}` }]);
  rows.push([{ text: "🔄 Refresh", callback_data: "pos" }, unitButton(unit, "pos:u"), { text: "🚀 Deploy", callback_data: "dep" }]);
  rows.push(MENU_ROW);
  return rows;
}

export async function showPositions(messageId = null) {
  let list;
  try {
    list = await buildPositionList();
  } catch (e) {
    log("positions_error", e.message);
    return sendMessageWithButtons(`❌ Gagal baca posisi: ${e.message}`, [[{ text: "🔄 Refresh", callback_data: "pos" }], MENU_ROW]);
  }
  if (!list.length) {
    const rows = [[{ text: "🔄 Refresh", callback_data: "pos" }, { text: "🚀 Deploy", callback_data: "dep" }], MENU_ROW];
    const text = `📊 <b>Positions</b> · 0 terbuka\n${HEAVY}\nTidak ada posisi terbuka.\n🕐 <i>diperbarui ${updatedAt()}</i>`;
    return messageId ? editHtmlWithButtons(text, messageId, rows) : sendHtmlWithButtons(text, rows);
  }
  return messageId ? editHtmlWithButtons(listText(list), messageId, listButtons(list)) : sendHtmlWithButtons(listText(list), listButtons(list));
}

// ─── Detail ──────────────────────────────────────────────────────

const isPro = (p) => p?.kind === "pro";
const PRO_BAR = 10;
const pctStr = (v) => `${Number(v.toFixed(1))}%`;

export function rangeBar(p) {
  const { lower_bin: lo, upper_bin: hi, active_bin: a } = p;
  if (![lo, hi, a].every(Number.isFinite)) return "▬".repeat(BAR);
  if (isPro(p) && p.in_range !== false) {
    const frac = hi === lo ? 1 : Math.min(1, Math.max(0, (a - lo) / (hi - lo)));
    const at = Math.round(frac * PRO_BAR);
    return `${"▬".repeat(at)}●${"▬".repeat(PRO_BAR - at)} ${pctStr(frac * 100)}`;
  }
  if (a > hi) return `${"▬".repeat(BAR)}${RIGHT}🔴`;
  if (a < lo) return `🔴${LEFT}${"▬".repeat(BAR)}`;
  const at = hi === lo ? 0 : Math.round(((a - lo) / (hi - lo)) * (BAR - 1));
  return `${"▬".repeat(at)}🟢${"▬".repeat(BAR - 1 - at)}`;
}

function rangeNote(p) {
  const { lower_bin: lo, upper_bin: hi, active_bin: a } = p;
  if (![lo, hi, a].every(Number.isFinite)) return null;
  if (isPro(p)) {
    if (a > hi) return `🔴 Out of range <b>${a - hi} bins</b> above the range`;
    if (a < lo) return `🔴 Out of range <b>${lo - a} bins</b> below the range`;
    return `↕️ Ruang: ▼ ${a - lo} bin · ▲ ${hi - a} bin`;
  }
  if (a > hi) return `🔴 Out of range <b>${a - hi} bins</b> above the range`;
  if (a < lo) return `🔴 Out of range <b>${lo - a} bins</b> below the range`;
  return `🟢 In range · <b>${hi - a} bins</b> to upper, <b>${a - lo} bins</b> to lower`;
}

/**
 * On-chain liquidity per price segment, as % of the thickest one (Pro only).
 * Overlapping ranges are split at every edge and summed, so the rows never overlap.
 */
export function proDistribution(p) {
  const ranges = (p.tick_ranges || []).map((r) => ({ lower: r.lower, upper: r.upper, l: BigInt(r.liquidity) })).filter((r) => r.l > 0n);
  if (!ranges.length) return null;
  const edges = [...new Set(ranges.flatMap((r) => [r.lower, r.upper]))].sort((a, b) => a - b);
  const segs = [];
  for (let i = 0; i < edges.length - 1; i++) {
    const [lo, hi] = [edges[i], edges[i + 1]];
    const l = ranges.reduce((t, r) => (r.lower <= lo && r.upper >= hi ? t + r.l : t), 0n);
    if (l > 0n) segs.push({ lo, hi, l });
  }
  const shown = segs.slice(0, 20);
  const peak = shown.reduce((m, s) => (s.l > m ? s.l : m), 0n);
  const labels = shown.map((s) => `[${s.lo},${s.hi})`);
  const w = Math.max(...labels.map((l) => l.length));
  const lines = shown.map((s, i) => {
    const pct = Number((s.l * 10000n) / peak) / 100;
    const full = Math.max(1, Math.round((pct / 100) * 8));
    return `${labels[i].padEnd(w)} ${"█".repeat(full)}${"░".repeat(8 - full)} ${pctStr(pct).padStart(5)}`;
  });
  if (segs.length > shown.length) lines.push(`… +${segs.length - shown.length} range`);
  return `<b>External</b> · On-chain distribution\n<pre>Ticks · liquidity (% of peak)\n${lines.join("\n")}</pre>`;
}

export function detailText(p, now = new Date(), unit = currentUnit()) {
  const u = unitView(p, unit);
  const oor = p.in_range === false;
  const note = rangeNote(p);
  const tail = [note, `💰 Fee terklaim · <b>${money(u.claimed)}</b>`, `⏱ Umur · <b>${formatAge(p.age_minutes)}</b>`, `📌 ${shortAddr(p.position)}`].filter(Boolean);
  const dist = isPro(p) ? proDistribution(p) : null;
  return [
    `📊 <b>${esc(positionName(p))}</b>${p.strategy ? ` · ${esc(strategyLabel(p.strategy))}` : ""}${unit === "sol" ? " · ◎ SOL" : ""}`,
    HEAVY,
    `💵 Value · <b>${money(u.value)}</b>`,
    `   ≈ ${money(u.valueAlt)}`,
    `${u.pnlRaw < 0 ? "📉" : "📈"} PnL · <b>${money(u.pnl)}</b> (${signedPct(u.pct)})`,
    `   ≈ ${money(u.pnlAlt)}`,
    `🧾 Fees · <b>${money(u.fees)}</b>`,
    `   ≈ ${money(u.feesAlt)}`,
    DASHED,
    ` ├ 📐 Bins: ${p.lower_bin ?? "?"} → ${p.upper_bin ?? "?"}`,
    ` ├ 🎚️ Active: ${p.active_bin ?? "?"}`,
    ` └ ${rangeBar(p)}`,
    DASHED,
    " ├ 🎯 TP off",
    ` ├ ${isPro(p) ? "🛑" : "🔴"} SL off`,
    ` └ ${oor ? "🚨 OUT OF RANGE" : isPro(p) ? "🟢 In-range" : "🟢 IN RANGE"}`,
    DASHED,
    ...tail.map((l, i) => ` ${i === tail.length - 1 ? "└" : "├"} ${l}`),
    `🕐 <i>diperbarui ${updatedAt(now)}</i>`,
    ...(dist ? ["", dist] : []),
  ].join("\n");
}

export function detailButtons(p, unit = currentUnit()) {
  const a = p.position;
  return [
    [{ text: "💸 Claim", callback_data: `pos:c:${a}` }],
    [{ text: "🚪 Exit", callback_data: `pos:x:${a}` }, { text: "🚪 Exit & Sell", callback_data: `pos:xs:${a}` }],
    [{ text: "🔄 Reposition", callback_data: `pos:rp:${a}` }, { text: "🔁 Withdraw & Add", callback_data: `flip:m:${a}` }],
    [{ text: "🎯 TP / SL", callback_data: "pos:soon:tpsl" }, { text: "🖼️ Card", callback_data: `pos:card:${a}` }, { text: isPrivate() ? "Show" : "Private", callback_data: `pos:priv:${a}` }],
    [{ text: "🌊 Meteora", url: `https://app.meteora.ag/${isPro(p) ? "dlmm-pro" : "dlmm"}/${p.pool}` }, { text: "🔍 Solscan", url: solscanAccount(a) }],
    [{ text: "⬅️ List", callback_data: "pos" }, unitButton(unit, `pos:u:${a}`), { text: "🔄 Refresh", callback_data: `pos:r:${a}` }],
  ];
}

async function showDetail(msg, address, fresh = false) {
  let p;
  try {
    p = await findPosition(address, fresh);
  } catch (e) {
    return sendMessage(`❌ Gagal baca posisi: ${e.message}`);
  }
  if (!p) return showPositions(msg.messageId);
  return editHtmlWithButtons(detailText(p), msg.messageId, detailButtons(p));
}

// ─── Actions ─────────────────────────────────────────────────────

const backTo = (a) => [{ text: "❌ Batal", callback_data: `pos:v:${a}` }];

async function confirmClaim(msg, a) {
  const p = await findPosition(a);
  if (!p) return showPositions(msg.messageId);
  return editHtmlWithButtons(claimPrompt(p), msg.messageId,
    [[{ text: "✅ Claim & Sell", callback_data: `pos:cs:${a}` }, { text: "Only Claim", callback_data: `pos:cg:${a}` }], backTo(a)]);
}

/** Claim confirm, short and to the point. */
export function claimPrompt(p) {
  const u = unitView(p, currentUnit());
  return [
    `💸 <b>Claim fees</b> · ${esc(positionName(p))}`,
    "────────────",
    `Unclaimed <b>${esc(u.fees)}</b> (${esc(u.feesAlt)})`,
    "",
    "<b>Claim &amp; Sell</b> · claim, swap fee token → SOL",
    "<b>Only Claim</b> · claim ke wallet",
  ].join("\n");
}

/** Raw balance of `mint` in the active wallet (all token accounts). */
async function tokenRaw(mint) {
  const res = await getConnection().getTokenAccountsByOwner(getWallet().publicKey, { mint: new PublicKey(mint) }, "confirmed");
  return res.value.reduce((t, a) => t + a.account.data.readBigUInt64LE(64), 0n);
}

/** Amount to sell after a claim: only what the claim added, never older wallet balance. */
export function claimedDelta(before, after) {
  return after > before ? after - before : 0n;
}

async function doClaim(msg, a, sell = false) {
  const p = await findPosition(a);
  if (!p) return showPositions(msg.messageId);
  await editHtmlWithButtons(sell ? "⏳ Claiming fees + jual ke SOL…" : "⏳ Claiming fees…", msg.messageId, []);
  const mint = sell && p.base_mint ? normalizeMint(p.base_mint) : null;
  let before = null;
  if (mint) {
    try { before = await tokenRaw(mint); } catch (e) { log("sell_error", `claim pre-balance ${mint}: ${e.message}`); }
  }
  const res = await (isPro(p) ? claimFeesPro : claimFees)({ position_address: p.position, pool_address: p.pool });
  if (res.dry_run) return sendMessageWithButtons("🧪 DRY RUN — claim tidak dikirim.", [MENU_ROW]);
  if (!res.success) return sendMessageWithButtons(`❌ Claim gagal: ${res.error}`, [MENU_ROW]);
  // The SDK may split a claim into several txs; one short link (the last one) keeps it tidy.
  const last = (res.txs || []).filter(Boolean).at(-1);
  const sold = sell ? await sellClaimed(p, mint, before) : null;
  const lines = claimLines(p, last, sold);
  return sendHtmlWithButtons(lines.filter(Boolean).join("\n"), [[{ text: "📊 Positions", callback_data: "pos" }], MENU_ROW]);
}

/**
 * Claim result: how much was claimed (unclaimed fee of the position right before the claim),
 * in the current unit with the other unit in brackets, plus one short tx link.
 *   ✅ Claim success · free-SOL
 *   Claimed   $1.23 (0.0081 SOL)
 *   Sold      free → SOL          (Claim & Sell only)
 *   Tx: claim · sell
 */
export function claimLines(p, lastTx, sold = null) {
  const u = unitView(p, currentUnit());
  const line = typeof sold === "string" ? sold : sold?.line;
  return [
    `✅ <b>Claim success</b> · ${esc(positionName(p))}`,
    `Claimed   <b>${esc(u.fees)}</b> (${esc(u.feesAlt)})`,
    line || null,
    txSteps([["claim", lastTx], ["sell", sold?.tx]]),
  ];
}

async function sellClaimed(p, mint, before) {
  const label = esc(p.pair?.split("-")[0] || "token");
  if (!mint) return "Fee cuma SOL, gak ada yang dijual.";
  if (before == null) return `⚠️ ${label} gak dijual: saldo awal gagal dibaca.`;
  try {
    let delta = 0n;
    // RPC can lag a slot after the claim: retry briefly.
    for (let i = 0; i < 6 && delta === 0n; i++) {
      delta = claimedDelta(before, await tokenRaw(mint));
      if (delta === 0n) await new Promise((r) => setTimeout(r, 400));
    }
    if (delta === 0n) return `Fee ${label} 0, gak ada yang dijual.`;
    const r = await swapToken({ input_mint: mint, output_mint: "So11111111111111111111111111111111111111112", amount: 0, amount_raw: delta.toString() });
    if (r?.success) return { line: `Sold      <b>${label} → SOL</b>`, tx: r.tx };
    return `⚠️ Gagal jual fee ${label}: ${esc(r?.error || "unknown")}`;
  } catch (e) {
    log("sell_error", `claim sell ${mint}: ${e.message}`);
    return `⚠️ Gagal jual fee ${label}: ${esc(e.message)}`;
  }
}

/** Fresh on-chain snapshot of a position; falls back to the cached list if the scan fails. */
async function freshPosition(a) {
  try {
    const p = await findPosition(a, true);
    if (p) return p;
  } catch (e) {
    log("positions_warn", `fresh scan ${a.slice(0, 8)}: ${e.message}`);
  }
  return findPosition(a);
}

async function confirmExit(msg, a, sell) {
  const p = await freshPosition(a);
  if (!p) return showPositions(msg.messageId);
  return editHtmlWithButtons(exitPrompt(p, sell), msg.messageId, [[{ text: sell ? "✅ Exit & Sell" : "✅ Exit", callback_data: `pos:${sell ? "xsg" : "xg"}:${a}` }, ...backTo(a)]]);
}

/** Exit confirm, short: value + PnL, then one line on what the button does. */
export function exitPrompt(p, sell) {
  const u = unitView(p, currentUnit());
  return [
    `🚪 <b>${sell ? "Exit &amp; Sell" : "Exit"}</b> · ${esc(positionName(p))}`,
    "────────────",
    `Value     <b>${esc(u.value)}</b>`,
    `PnL       <b>${esc(u.pnl)} (${esc(signedPct(u.pct))})</b>`,
    "",
    sell ? "Withdraw 100% + claim + close, swap token → SOL" : "Withdraw 100% + claim + close, token tetap di wallet",
  ].join("\n");
}

/**
 * Exit & Sell: sell only the tokens the close itself put in the wallet (balance after - before).
 * Tokens of the same mint that were already in the wallet are never sold. Without a readable
 * pre-close balance nothing is sold (no guessing).
 */
export async function sellExited(p, mint, before, { readRaw = tokenRaw, swap = swapToken, delayMs = 400 } = {}) {
  const label = esc(p.pair?.split("-")[0] || shortAddr(mint || ""));
  if (!mint) return { lines: [] };
  if (before == null) return { lines: [`⚠️ ${label} gak dijual: saldo sebelum exit gagal dibaca. Token ada di wallet.`] };
  try {
    let delta = 0n;
    // Right after close the RPC node can lag a slot: retry briefly instead of a fixed sleep.
    for (let i = 0; i < 6 && delta === 0n; i++) {
      delta = claimedDelta(before, await readRaw(mint));
      if (delta === 0n) await new Promise((r) => setTimeout(r, delayMs));
    }
    if (delta === 0n) return { lines: ["Tidak ada token posisi yang perlu dijual."] };
    const r = await swap({ input_mint: mint, output_mint: "So11111111111111111111111111111111111111112", amount: 0, amount_raw: delta.toString() });
    // The sell tx goes on the single Tx line of the caption (Tx: exit · sell).
    if (r?.success) return { lines: [`Sold      <b>${label} → SOL</b>`], tx: r.tx };
    return { lines: [`⚠️ Gagal jual ${label}: ${esc(r?.error || "unknown")}`] };
  } catch (e) {
    log("sell_error", `exit sell ${mint}: ${e.message}`);
    return { lines: [`⚠️ Gagal jual ${label}: ${esc(e.message)}`] };
  }
}

/**
 * Card data from a position snapshot. `exit` = true when the position was just closed.
 * `unit` follows the Positions ◎ / $ toggle: in SOL the card (and win/lose) reads PnL in SOL.
 */
export async function cardData(p, { exit = false, exitLabel, unit = currentUnit(), candles: given } = {}) {
  const pnl = pnlUsd(p);
  const sol = unit === "sol";
  const now = Math.floor(Date.now() / 1000);
  const ageMin = Number.isFinite(Number(p.age_minutes)) ? Number(p.age_minutes) : null;
  const opened = p.opened_at ? Math.floor(new Date(p.opened_at).getTime() / 1000) : ageMin != null ? now - ageMin * 60 : null;
  let candles = given || [];
  const strategyP = detectStrategy(p, { customs: listCustom() });
  if (opened && !given) {
    try { candles = await fetchCandles(p.pool, opened, now); } catch (e) { log("card_warn", `candles: ${e.message}`); }
  }
  const strategy = await strategyP;
  const basis = valueUsd(p) - pnl;
  const basisSol = valueSol(p) - pnlSol(p);
  const lo = num(p.lower_bin), hi = num(p.upper_bin);
  return {
    win: sol ? pnlSol(p) >= 0 : pnl >= 0,
    unit: sol ? "sol" : "usd",
    pnlSol: pnlSol(p),
    depositSol: basisSol > 0 ? basisSol : null,
    exitValueSol: valueSol(p),
    feesSol: claimedSol(p) + feesSol(p),
    pair: positionName(p),
    subtitle: isPro(p) ? "DLMM PRO" : null,
    kindLabel: isPro(p) ? "DLMM PRO" : "DLMM",
    pnlUsd: pnl,
    pnlPct: sol ? pnlPctSol(p) : num(p.pnl_pct),
    depositUsd: basis > 0 ? basis : null,
    exitValueUsd: valueUsd(p),
    feesUsd: claimedUsd(p) + feesUsd(p),
    durationText: durationSince(p.opened_at) || (ageMin != null ? formatAge(ageMin) : null),
    strategy: strategy ? strategyLabel(strategy) : null,
    bins: Number.isFinite(lo) && Number.isFinite(hi) && hi >= lo ? hi - lo + 1 : null,
    exitLabel: exitLabel || (exit ? "MANUAL EXIT" : "OPEN"),
    candles,
    entryTime: opened,
    entryPrice: opened && candles.length ? priceAt(candles, opened) : null,
    exitTime: candles.length ? now : null,
    // Exit = the pool's own price now (on-chain), not a candle estimate.
    exitPrice: num(p.pool_price) > 0 ? num(p.pool_price) : candles.length ? candles.at(-1).c : null,
    rangeLow: num(p.range_price_low) > 0 ? num(p.range_price_low) : null,
    rangeHigh: num(p.range_price_high) > 0 ? num(p.range_price_high) : null,
    inRange: p.in_range == null ? null : p.in_range !== false,
    closedAt: `${new Date().toISOString().replace("T", " ").slice(0, 16)} UTC`,
    private: isPrivate(),
  };
}

async function sendCard(p, title, opts = {}) {
  try {
    const u = unitView(p, currentUnit());
    const png = await renderPnlCard(await cardData(p, opts));
    return !!(await sendPhotoHtml(png, cardCaption(p)));
  } catch (e) {
    log("card_warn", `PnL card gagal: ${e.message}`);
    return false;
  }
}

async function doExit(msg, a, sell) {
  await editHtmlWithButtons("⏳ Closing position…", msg.messageId, []);
  // Value / PnL / fees are read again right before the close: the card and history must show
  // the position as it was at exit, not the numbers from whenever the screen was last opened.
  const p = await freshPosition(a);
  if (!p) return showPositions(msg.messageId);
  // Exit & Sell: read the token balance BEFORE closing, so only what the exit adds gets sold.
  const mint = sell && p.base_mint ? normalizeMint(p.base_mint) : null;
  let before = null;
  if (mint) {
    try { before = await tokenRaw(mint); } catch (e) { log("sell_error", `exit pre-balance ${mint}: ${e.message}`); }
  }
  const res = await (isPro(p) ? closePositionPro : closePosition)({ position_address: p.position, pool_address: p.pool });
  if (res.dry_run) return sendMessageWithButtons("🧪 DRY RUN — exit tidak dikirim.", [MENU_ROW]);
  if (!res.success) return sendMessageWithButtons(`❌ Exit gagal: ${res.error}`, [MENU_ROW]);
  removePosition(p.position);
  removeAutoCfg(p.position);
  forgetWatched(p.position);
  addHistory({
    position: p.position, pool: p.pool, pool_name: positionName(p), strategy: p.strategy || null,
    amount_sol: p.amount_sol ?? null, pnl_usd: pnlUsd(p), pnl_pct: num(p.pnl_pct),
    fees_usd: claimedUsd(p) + feesUsd(p), opened_at: p.opened_at || null, closed_at: new Date().toISOString(),
  });
  const autoCard = loadSettings().autoPnlCard !== false;
  // The card is rendered while the sell runs; card + result go out as ONE message (photo + caption).
  const cardPromise = autoCard
    ? cardData(p, { exit: true, exitLabel: sell ? "EXIT & SELL" : "MANUAL EXIT" }).then(renderPnlCard).catch((e) => { log("card_warn", `PnL card gagal: ${e.message}`); return null; })
    : Promise.resolve(null);
  let sold = { lines: [] };
  if (sell && res.already_closed) {
    sold = { lines: ["Posisi sudah tertutup sebelumnya, tidak ada token yang dijual."] };
  } else if (sell) {
    await editHtmlWithButtons("⏳ Posisi ditutup, jual token ke SOL…", msg.messageId, []).catch(() => null);
    sold = await sellExited(p, mint, before);
  }
  const png = await cardPromise;
  getSession().data.posList = null; // list is stale after an exit; other session state stays
  const text = exitCaption(p, { sell, alreadyClosed: res.already_closed, txs: [...(res.claim_txs || []), ...(res.close_txs || [])], sold: sold.lines, sellTx: sold.tx });
  const kb = [[{ text: "📊 Positions", callback_data: "pos" }], MENU_ROW];
  if (png && (await sendPhotoHtml(png, text, kb))) {
    await deleteMessage(msg.messageId).catch(() => null);
    return null;
  }
  return sendHtmlWithButtons(text, kb);
}

/**
 * Reposition result:
 *   ✅ Reposition success · free-SOL
 *   ────────────
 *   Side      SOL · below price
 *   Position  <code>92ed…</code>
 *   Tx: exit · deploy
 */
export function repositionText(p, res) {
  return [
    `✅ <b>Reposition success</b> · ${esc(positionName(p))}`,
    "────────────",
    `Side      <b>${res.side === "y" ? `${esc(quoteSymbol(p))} · below price` : "Token · above price"}</b>`,
    `Position  <code>${res.position}</code>`,
    txSteps([["exit", res.close_txs], ["deploy", res.deploy?.txs]]),
  ].filter(Boolean).join("\n");
}

/**
 * Exit result under the PnL card (same look as the EVM close card):
 *   ✅ Exit & Sell selesai · free-SOL
 *   ────────────
 *   Nilai     $435.12
 *   PnL       -$0.26 (-0.06%)
 *   Sold      free → SOL
 *   Tx: exit · sell        (one short link per step)
 */
/**
 * Caption under a live position card:
 *   📈 LEANBOY-SOL · DLMM
 *   ────────────
 *   Value     $657.20
 *   PnL       +$20.07 (+3.15%)
 *   Fees      $4.10
 *   Range     🟢 in range
 */
export function cardCaption(p) {
  const u = unitView(p, currentUnit());
  const oor = p.in_range === false;
  const priv = isPrivate();
  return [
    `${u.pnlRaw < 0 ? "📉" : "📈"} <b>${esc(positionName(p))}</b> · ${isPro(p) ? "DLMM PRO" : "DLMM"}`,
    "────────────",
    priv ? null : `Value     <b>${esc(money(u.value))}</b>`,
    priv ? `PnL       <b>${esc(signedPct(u.pct))}</b>` : `PnL       <b>${esc(money(u.pnl))} (${esc(signedPct(u.pct))})</b>`,
    priv ? null : `Fees      ${esc(money(u.fees))}`,
    p.in_range == null ? null : `Range     ${oor ? "🔴 out of range" : "🟢 in range"}`,
  ].filter(Boolean).join("\n");
}

export function exitCaption(p, { sell = false, alreadyClosed = false, txs = [], sold = [], sellTx = null } = {}) {
  const u = unitView(p, currentUnit());
  return [
    `✅ <b>${sell ? "Exit &amp; Sell selesai" : "Posisi ditutup"}</b> · ${esc(positionName(p))}${alreadyClosed ? " (sudah tertutup on-chain)" : ""}`,
    "────────────",
    `Nilai     <b>${esc(u.value)}</b>`,
    `PnL       <b>${esc(u.pnl)} (${esc(signedPct(u.pct))})</b>`,
    ...sold,
    txSteps([["exit", txs], ["sell", sellTx]]),
  ].filter(Boolean).join("\n");
}

async function onCard(msg, a) {
  const p = await freshPosition(a);
  if (!p) return showPositions(msg.messageId);
  if (!(await sendCard(p, "PnL"))) await sendMessage("⚠️ Card gagal dibuat.");
  return null;
}

/** Flip USD <-> SOL (saved, so every Positions screen keeps it), redraw from the cached list. */
async function onUnit(msg, a) {
  const st = loadSettings();
  st.pnlUnit = st.pnlUnit === "sol" ? "usd" : "sol";
  saveSettings(st);
  if (a) return showDetail(msg, a);
  const cached = getSession().data.posList;
  if (cached?.length) return editHtmlWithButtons(listText(cached), msg.messageId, listButtons(cached));
  return showPositions(msg.messageId);
}

async function onPrivate(msg, a) {
  const s = getSession();
  s.data.privateMode = !s.data.privateMode;
  return showDetail(msg, a);
}

// ─── Reposition ──────────────────────────────────────────────────
// Out of range only: exit fully, then reopen around the current price with what came out,
// same width and strategy. Price above the range (all SOL) → below price; price below the
// range (all token) → above price. Nothing is sold.

const repoBusy = new Set();

/** Quote token of a position (the Y side): "RUSH-USDC" -> USDC, default SOL. */
export const quoteSymbol = (p) => String(p.pool_name || p.pair || "").split(/[-/]/)[1] || "SOL";

/** Plain-language side for the confirm screen. */
export function repositionSummary(p, strategy) {
  if (p.in_range === true) return null;
  const pro = p.kind === "pro" && Number.isFinite(p.active_tick);
  const above = pro ? Number(p.active_tick) >= Number(p.upper_tick) : Number(p.active_bin) > Number(p.upper_bin);
  const below = pro ? Number(p.active_tick) < Number(p.lower_tick) : Number(p.active_bin) < Number(p.lower_bin);
  if (!above && !below) return null;
  const quote = quoteSymbol(p);
  return {
    side: above ? "y" : "x",
    text: above
      ? `Out of range ↑ · isinya ${quote} → reopen di bawah harga`
      : "Out of range ↓ · isinya token → reopen di atas harga",
    strategy: strategy || null,
  };
}

// ─── Reposition: confirm screen with ⚙️ Atur / 🔄 Refresh / ✅ Konfirmasi ─────────
// Choices live per position (not in the session) so another flow cannot wipe them.
const repoDraft = new Map(); // position -> { strategy, width, amount }

// ─── Reposition amount ───────────────────────────────────────────────────────────
// amount = null -> everything that comes out of the old position (default, same as before)
//        | { sol: n } -> exactly n SOL (SOL side of a SOL pool; tops up from the wallet if more)
//        | { pct: n } -> n % of what comes out (token side or a USDC/other quote pool)
const SOL_REPO_RESERVE = 0.1; // classic keeps ~0.1 SOL for rent + fees, Pro ~0.04 + rent reserve

/** True when the re-add side is SOL (so an exact SOL amount makes sense). */
export const repoSolSide = (p, side) => side === "y" && quoteSymbol(p).toUpperCase() === "SOL";

/** Label of the amount choice. `estSol` = SOL the old position holds now. */
export function repoAmountLabel(amount, p, side, estSol) {
  const what = side === "y" ? quoteSymbol(p) : "token";
  if (!amount) return repoSolSide(p, side) && estSol > 0 ? `Semua · ≈ ${fmtSol(estSol)} SOL` : `Semua ${what} hasil posisi lama`;
  if (amount.sol != null) return `${fmtSol(amount.sol)} SOL`;
  return `${amount.pct}% ${what} hasil posisi lama`;
}

/**
 * Wallet check BEFORE the old position is closed: an exact SOL amount above what comes out is
 * topped up from the wallet. Returns an error string, or null when it fits.
 */
export function repoAmountError(amount, { estSol, walletSol }) {
  if (!amount || amount.sol == null) return null;
  if (!Number.isFinite(walletSol)) return "Saldo wallet gagal dibaca, coba 🔄 Refresh.";
  const max = Math.max(0, num(estSol) + walletSol - SOL_REPO_RESERVE);
  if (amount.sol > max) return `Saldo kurang. Maks ≈ ${fmtSol(max)} SOL (isi posisi + wallet, sisa ${SOL_REPO_RESERVE} SOL buat sewa + gas).`;
  return null;
}

const fmtSol = (v) => String(Number(num(v).toFixed(num(v) >= 10 ? 2 : 4)));

/** SOL the old position holds now (only meaningful on the SOL side, where it is all SOL). */
const repoEstSol = (p) => num(p.total_value_sol);

async function walletSolNow() {
  const b = await Promise.race([getWalletBalances({}).catch(() => null), new Promise((r) => setTimeout(() => r(null), 2500))]);
  return b && !b.error && Number.isFinite(b.sol) ? b.sol : NaN;
}

/** Price step of one unit: classic bin step, or one Pro tick-spacing column, in bps. */
const unitBps = (p) => (isPro(p) ? (1.0001 ** num(p.tick_spacing) - 1) * 1e4 : num(p.bin_step));

/** Width of the old range in units (bins / Pro columns). */
export function oldWidth(p) {
  if (isPro(p)) return Math.max(1, Math.round((num(p.upper_tick) - num(p.lower_tick)) / num(p.tick_spacing)));
  return Math.max(1, num(p.upper_bin) - num(p.lower_bin) + 1);
}

/** % price span of `n` units: SOL side below price measures the drop, token side above the rise. */
export function widthPct(n, stepBps, side) {
  const s = num(stepBps) / 1e4;
  if (!(s > 0) || !(n > 0)) return null;
  return side === "y" ? (1 - (1 + s) ** -n) * 100 : ((1 + s) ** n - 1) * 100;
}

/** Units needed to span `pct` % of price on that side. */
export function unitsForPct(pct, stepBps, side) {
  const s = num(stepBps) / 1e4, q = num(pct) / 100;
  if (!(s > 0) || !(q > 0) || (side === "y" && q >= 1)) return null;
  const n = side === "y" ? -Math.log(1 - q) / Math.log(1 + s) : Math.log(1 + q) / Math.log(1 + s);
  return Math.max(1, Math.ceil(n - 1e-9));
}

/** New range the reposition would open right now (same math as the engines). */
export function repositionPlan(p, side, width) {
  if (isPro(p)) {
    const sp = num(p.tick_spacing), f = Math.floor(num(p.active_tick) / sp) * sp;
    const t = side === "x" ? { lower: f + sp, upper: f + sp + width * sp } : { lower: f - width * sp, upper: f };
    return { ...t, units: width, pct: widthPct(width, unitBps(p), side) };
  }
  const act = num(p.active_bin);
  const r = side === "x" ? { lower: act + 1, upper: act + width } : { lower: act - width + 1, upper: act };
  return { ...r, units: width, pct: widthPct(width, unitBps(p), side) };
}

const pct1 = (v) => (v == null ? "-" : `${Number(v.toFixed(v >= 10 ? 0 : 1))}%`);

async function loadRepo(a, { fresh = true } = {}) {
  const p = await findPosition(a, fresh);
  if (!p) return null;
  let d = repoDraft.get(a);
  if (!d) {
    d = { strategy: await detectStrategy(p, { customs: listCustom() }).catch(() => null), width: oldWidth(p) };
    repoDraft.set(a, d);
  }
  return { p, d, sum: repositionSummary(p, d.strategy) };
}

function repoText(p, d, sum) {
  const plan = repositionPlan(p, sum.side, d.width);
  const unit = isPro(p) ? "kolom" : "bin";
  const old = oldWidth(p);
  return [
    `🔄 <b>Reposition</b> · ${esc(positionName(p))}`,
    "────────────",
    esc(sum.text),
    `Strategy  <b>${d.strategy ? esc(strategyLabel(d.strategy)) : "pilih di ⚙️ Atur"}</b>`,
    `Range     <b>${plan.units} ${unit}</b> (${pct1(plan.pct)} ${sum.side === "y" ? "below" : "above"})${d.width === old ? "" : ` · lama ${old}`}`,
    `Amount    <b>${esc(repoAmountLabel(d.amount, p, sum.side, repoEstSol(p)))}</b>`,
    ...(d.amountError ? [`⚠️ ${esc(d.amountError)}`] : []),
    `🕐 <i>${updatedAt()}</i>`,
  ].join("\n");
}

const repoButtons = (a, d) => [
  [{ text: "⚙️ Atur", callback_data: `pos:rpa:${a}` }, { text: "🔄 Refresh", callback_data: `pos:rpr:${a}` }, { text: "✅ Konfirmasi", callback_data: d.strategy && !d.amountError ? `pos:rpg:${a}` : `pos:rpa:${a}` }],
  backTo(a),
];

async function confirmReposition(msg, a, { keepDraft = false } = {}) {
  if (!keepDraft) repoDraft.delete(a);
  const r = await loadRepo(a);
  if (!r) return showPositions(msg.messageId);
  if (!r.sum) {
    repoDraft.delete(a);
    return editHtmlWithButtons(`🔄 <b>Reposition</b> · ${esc(positionName(r.p))}\nMasih in range, belum perlu reposition.`, msg.messageId, [[{ text: "⬅️ Kembali", callback_data: `pos:v:${a}` }]]);
  }
  r.d.amountError = repoAmountError(r.d.amount, { estSol: repoEstSol(r.p), walletSol: r.d.amount?.sol != null ? await walletSolNow() : NaN });
  return editHtmlWithButtons(repoText(r.p, r.d, r.sum), msg.messageId, repoButtons(a, r.d));
}


async function repoSettings(msg, a) {
  const r = await loadRepo(a, { fresh: false });
  if (!r?.sum) return confirmReposition(msg, a);
  const { p, d, sum } = r;
  const strats = strategyChoices(isPro(p) ? "pro" : "dlmm");
  const old = oldWidth(p), step = unitBps(p);
  const widths = [{ key: "o", n: old, label: `Sama (${old})` }];
  for (const [i, rp] of (loadSettings().rangePresets || []).entries()) {
    const n = unitsForPct(rp.down, step, sum.side);
    if (n && !widths.some((w) => w.n === n)) widths.push({ key: String(i), n, label: `${rp.down}%` });
  }
  const unit = isPro(p) ? "kolom" : "bin";
  const solSide = repoSolSide(p, sum.side);
  const est = repoEstSol(p);
  return editHtmlWithButtons([
    `⚙️ <b>Reposition settings</b> · ${esc(positionName(p))}`,
    "────────────",
    `Strategy  <b>${d.strategy ? esc(strategyLabel(d.strategy)) : "-"}</b>`,
    `Range     <b>${d.width} ${unit}</b> (${pct1(widthPct(d.width, step, sum.side))})`,
    `Amount    <b>${esc(repoAmountLabel(d.amount, p, sum.side, est))}</b>`,
    solSide ? "<i>Amount > isi posisi = top up dari wallet</i>" : `<i>% dari ${sum.side === "y" ? esc(quoteSymbol(p)) : "token"} hasil exit</i>`,
  ].join("\n"), msg.messageId, [
    ...chunk(strats.map((c) => ({ text: d.strategy === c.key ? `✅ ${c.label}` : c.label, callback_data: `pos:rps:${a}:${c.code}` }))),
    widths.map((w) => ({ text: d.width === w.n ? `✅ ${w.label}` : w.label, callback_data: `pos:rpw:${a}:${w.key}` })),
    ...repoAmountRows(a, d, solSide),
    [{ text: "⬅️ Kembali", callback_data: `pos:rpb:${a}` }],
  ]);
}

/** Amount buttons: "Semua" + SOL presets + typed (SOL side), or "Semua" + 25/50/75 % (other sides). */
export function repoAmountRows(a, d, solSide) {
  const cur = d.amount;
  const mark = (on, t) => (on ? `✅ ${t}` : t);
  const all = { text: mark(!cur, "Semua"), callback_data: `pos:rpm:${a}:all` };
  if (!solSide) {
    return [[all, ...[25, 50, 75].map((n) => ({ text: mark(cur?.pct === n, `${n}%`), callback_data: `pos:rpm:${a}:p${n}` }))]];
  }
  const presets = (loadSettings().amountPresets || []).slice(0, 4);
  const typed = cur?.sol != null && !presets.includes(cur.sol);
  return [
    [all, ...presets.map((v, i) => ({ text: mark(cur?.sol === v, `${v} SOL`), callback_data: `pos:rpm:${a}:s${i}` }))],
    [{ text: mark(typed, typed ? `✏️ ${fmtSol(cur.sol)} SOL` : "✏️ Ketik SOL"), callback_data: `pos:rpm:${a}:t` }],
  ];
}

/** "pos:rpm" arg = "<position>:<all|s<preset>|p<pct>|t>". */
async function repoPickAmount(msg, arg) {
  const [a, key] = String(arg).split(":");
  const r = await loadRepo(a, { fresh: false });
  if (!r?.sum) return confirmReposition(msg, a);
  const solSide = repoSolSide(r.p, r.sum.side);
  let amount = r.d.amount ?? null;
  if (key === "all") amount = null;
  else if (/^p\d+$/.test(key || "") && !solSide) amount = { pct: Number(key.slice(1)) };
  else if (/^s\d+$/.test(key || "") && solSide) {
    const v = (loadSettings().amountPresets || [])[Number(key.slice(1))];
    if (v > 0) amount = { sol: v };
  } else if (key === "t" && solSide) {
    const prompt = await sendMessage("Ketik amount SOL buat posisi baru, mis: 2.5");
    const promptId = prompt?.result?.message_id;
    const handler = async (text, incoming) => {
      await deleteMessage(incoming?.message_id).catch(() => null);
      const v = Number(String(text || "").trim().replace(",", "."));
      if (!(v > 0) || v > 1e6) {
        getSession().awaitingText = handler;
        return sendMessage("❌ Amount harus angka > 0. Ketik lagi.");
      }
      await deleteMessage(promptId).catch(() => null);
      repoDraft.set(a, { ...(repoDraft.get(a) || r.d), amount: { sol: v } });
      return repoSettings(msg, a);
    };
    getSession().awaitingText = handler;
    return null;
  }
  repoDraft.set(a, { ...r.d, amount });
  return repoSettings(msg, a);
}

/** "pos:rps" arg = "<position>:<strategy>". */
async function repoPickStrategy(msg, arg) {
  const [a, k] = String(arg).split(":");
  const d = repoDraft.get(a) || {};
  const key = resolveStrategy(k);
  const p = key ? await findPosition(a).catch(() => null) : null;
  if (key && strategyChoices(p && isPro(p) ? "pro" : "dlmm").some((c) => c.key === key)) repoDraft.set(a, { ...d, strategy: key, width: d.width });
  return repoSettings(msg, a);
}

/** "pos:rpw" arg = "<position>:<o|preset index>". */
async function repoPickWidth(msg, arg) {
  const [a, key] = String(arg).split(":");
  const r = await loadRepo(a, { fresh: false });
  if (!r?.sum) return confirmReposition(msg, a);
  let n = oldWidth(r.p);
  if (key !== "o") {
    const rp = (loadSettings().rangePresets || [])[Number(key)];
    n = rp ? unitsForPct(rp.down, unitBps(r.p), r.sum.side) || n : n;
  }
  repoDraft.set(a, { ...r.d, width: n });
  return repoSettings(msg, a);
}

async function doReposition(msg, a) {
  if (repoBusy.has(a)) return sendMessage("⏳ Reposition posisi ini masih berjalan.");
  const p = await findPosition(a, true);
  if (!p) return showPositions(msg.messageId);
  repoBusy.add(a);
  try {
    const choice = repoDraft.get(a) || { strategy: await detectStrategy(p, { customs: listCustom() }).catch(() => null), width: oldWidth(p) };
    if (!choice.strategy) return repoSettings(msg, a); // never fall back to Spot silently
    // Amount check before anything is closed: the old position must never close into a deploy that cannot fit.
    const amountErr = repoAmountError(choice.amount, { estSol: repoEstSol(p), walletSol: choice.amount?.sol != null ? await walletSolNow() : NaN });
    if (amountErr) {
      repoDraft.set(a, { ...choice, amountError: amountErr });
      return confirmReposition(msg, a, { keepDraft: true });
    }
    await editHtmlWithButtons("⏳ Reposition berjalan…", msg.messageId, []);
    const res = await (isPro(p) ? repositionPro : repositionClassic)({
      position_address: p.position, pool_address: p.pool, strategy: choice.strategy, pool_name: positionName(p),
      ...(isPro(p) ? { columns: choice.width } : { bins: choice.width }),
      ...(choice.amount?.sol != null ? { amount_raw: BigInt(Math.floor(choice.amount.sol * 1e9)) } : {}),
      ...(choice.amount?.pct != null ? { amount_pct: choice.amount.pct } : {}),
    });
    repoDraft.delete(a);
    if (res.dry_run) return sendMessageWithButtons("🧪 DRY RUN · reposition tidak dikirim.", [MENU_ROW]);
    const oldTxs = res.close_txs || [];
    if (!res.success) {
      if (res.close_txs?.length) {
        // The old position is gone: forget it like an exit.
        removePosition(p.position); removeAutoCfg(p.position); forgetWatched(p.position);
        const tail = res.uncertain ? "Cek 📊 Positions sebelum coba lagi." : "Aset hasil exit ada di wallet, belum ada posisi baru.";
        return sendHtmlWithButtons([`⚠️ Posisi lama sudah ditutup, tapi posisi baru gagal dibuka: ${esc(res.error)}`, tail, txSteps([["exit", oldTxs]])].filter(Boolean).join("\n"), [[{ text: "📊 Positions", callback_data: "pos" }], MENU_ROW]);
      }
      return sendMessageWithButtons(`❌ Reposition gagal: ${res.error}`, [[{ text: "📊 Positions", callback_data: "pos" }], MENU_ROW]);
    }
    removePosition(p.position); removeAutoCfg(p.position); forgetWatched(p.position);
    const d = res.deploy;
    addPosition({
      position: res.position, pool: p.pool, pool_name: positionName(p), kind: isPro(p) ? "pro" : "dlmm",
      strategy: res.strategy, amount_sol: res.side === "y" ? Number(res.amount_raw) / 1e9 : null,
      min_bin: d.bin_range.min, max_bin: d.bin_range.max, opened_at: new Date().toISOString(), alerted: false,
    });
    getSession().data.posList = null;
    return sendHtmlWithButtons(repositionText(p, res), [[{ text: "📊 Positions", callback_data: "pos" }], MENU_ROW]);
  } finally {
    repoBusy.delete(a);
  }
}

function onSoon(msg, key) {
  return { toast: `🚧 ${SOON[key] || "Fitur ini"} belum tersedia` };
}

export function registerPositionsFlow({ commandHandlers, callbackHandlers }) {
  commandHandlers["/positions"] = () => showPositions();
  callbackHandlers.push(
    { prefix: "pos", fn: (msg) => showPositions(msg.messageId) },
    { prefix: "pos:v", fn: (msg, a) => showDetail(msg, a) },
    { prefix: "pos:r", fn: (msg, a) => showDetail(msg, a, true) },
    { prefix: "pos:c", fn: confirmClaim },
    { prefix: "pos:cg", fn: (msg, a) => doClaim(msg, a, false) },
    { prefix: "pos:cs", fn: (msg, a) => doClaim(msg, a, true) },
    { prefix: "pos:x", fn: (msg, a) => confirmExit(msg, a, false) },
    { prefix: "pos:xg", fn: (msg, a) => doExit(msg, a, false) },
    { prefix: "pos:xs", fn: (msg, a) => confirmExit(msg, a, true) },
    { prefix: "pos:xsg", fn: (msg, a) => doExit(msg, a, true) },
    { prefix: "pos:card", fn: onCard },
    { prefix: "pos:priv", fn: onPrivate },
    { prefix: "pos:u", fn: onUnit },
    { prefix: "pos:soon", fn: onSoon, answersCallback: true },
    { prefix: "pos:rp", fn: confirmReposition },
    { prefix: "pos:rpg", fn: doReposition },
    { prefix: "pos:rpa", fn: repoSettings },
    { prefix: "pos:rpr", fn: (msg, a) => confirmReposition(msg, a, { keepDraft: true }) },
    { prefix: "pos:rpb", fn: (msg, a) => confirmReposition(msg, a, { keepDraft: true }) },
    { prefix: "pos:rps", fn: repoPickStrategy },
    { prefix: "pos:rpw", fn: repoPickWidth },
    { prefix: "pos:rpm", fn: repoPickAmount },
  );
}
