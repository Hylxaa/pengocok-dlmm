import { sendMessageWithButtons, editMessageWithButtons, sendPhotoHtml, sendMessage } from "../telegram.js";
import { loadHistory } from "../store.js";
import { fmtNum, fmtUsd, strategyLabel } from "./format.js";
import { getSession } from "./session.js";
import { renderPnlCard, fetchCandles, priceAt } from "./pnl-card.js";
import { log } from "../logger.js";

const MENU_ROW = [{ text: "⬅️ Menu", callback_data: "menu" }];
const SHOWN = 10;
const esc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
// Same Private switch as 📊 Positions (session), so both screens agree.
const isPrivate = () => Boolean(getSession().data.privateMode);

function durationBetween(openedAt, closedAt) {
  if (!openedAt || !closedAt) return null;
  const ms = new Date(closedAt).getTime() - new Date(openedAt).getTime();
  if (!Number.isFinite(ms) || ms < 0) return null;
  const m = Math.floor(ms / 60000);
  const h = Math.floor(m / 60);
  const d = Math.floor(h / 24);
  if (d > 0) return `${d}h ${h % 24}j`;
  if (h > 0) return `${h}j ${m % 60}m`;
  return `${m}m`;
}

function historyLine(e, i, priv = false) {
  const win = Number(e.pnl_usd) >= 0;
  const when = e.closed_at ? e.closed_at.slice(0, 16).replace("T", " ") : "?";
  const dur = durationBetween(e.opened_at, e.closed_at);
  const pct = `${Number(e.pnl_pct) >= 0 ? "+" : ""}${fmtNum(e.pnl_pct, 2)}%`;
  return [
    `${i + 1}. ${win ? "🟢" : "🔴"} ${e.pool_name}${e.strategy ? ` [${strategyLabel(e.strategy)}]` : ""}`,
    priv ? `   PnL: ${pct}` : `   PnL: ${fmtUsd(e.pnl_usd)} (${pct})${e.amount_sol ? ` | ${e.amount_sol} SOL` : ""}`,
    `   ${when} UTC${dur ? ` | durasi ${dur}` : ""}`,
  ].join("\n");
}

/** Pure: one 🖼️ card button per shown entry (5 per row), then Private/Show · Refresh · Menu. */
export function historyButtons(recent, priv = false) {
  const cards = recent.map((e, i) => ({ text: `🖼️ ${i + 1}`, callback_data: `hist:c:${e.position}` }));
  const rows = [];
  for (let i = 0; i < cards.length; i += 5) rows.push(cards.slice(i, i + 5));
  rows.push([{ text: priv ? "Show" : "Private", callback_data: "hist:priv" }, { text: "🔄 Refresh", callback_data: "hist" }, ...MENU_ROW]);
  return rows;
}

/** Pure: History text. Private hides every $ amount (total + per row), percentages stay. */
export function historyText(all, priv = false) {
  const recent = all.slice(-SHOWN).reverse(); // newest first
  const totalPnl = all.reduce((s, e) => s + (Number(e.pnl_usd) || 0), 0);
  const wins = all.filter((e) => Number(e.pnl_usd) >= 0).length;
  const header =
    `📜 History (${all.length} posisi | ${wins}W/${all.length - wins}L)` +
    (priv ? "" : `\nTotal PnL: ${fmtUsd(totalPnl)}`);
  return [header, ...recent.map((e, i) => historyLine(e, i, priv)), "🖼️ Tap a number for its PnL card."].join("\n\n");
}

async function showHistory(messageId = null) {
  const all = loadHistory();
  if (!all.length) {
    const rows = [[{ text: "🔄 Refresh", callback_data: "hist" }, ...MENU_ROW]];
    const text = "No closed positions yet.";
    if (messageId) return editMessageWithButtons(text, messageId, rows);
    return sendMessageWithButtons(text, rows);
  }
  const priv = isPrivate();
  const text = historyText(all, priv);
  const rows = historyButtons(all.slice(-SHOWN).reverse(), priv);
  if (messageId) return editMessageWithButtons(text, messageId, rows);
  return sendMessageWithButtons(text, rows);
}

/**
 * Card data for a closed history entry. Deposit comes from the saved PnL and %, exit value =
 * deposit + PnL; the chart = real candles of the pool over the position's life.
 */
export async function historyCardData(e, { candles: given, kind: givenKind, priv = isPrivate() } = {}) {
  const pnl = Number(e.pnl_usd) || 0;
  const pct = Number(e.pnl_pct);
  const deposit = Number.isFinite(pct) && Math.abs(pct) > 1e-9 ? pnl / (pct / 100) : null;
  const opened = e.opened_at ? Math.floor(new Date(e.opened_at).getTime() / 1000) : null;
  const closed = e.closed_at ? Math.floor(new Date(e.closed_at).getTime() / 1000) : null;
  let candles = given || [];
  if (!given && opened && closed && e.pool) {
    try { candles = await fetchCandles(e.pool, opened, closed); } catch (err) { log("card_warn", `history candles: ${err.message}`); }
  }
  let kind = givenKind;
  if (!kind && e.pool) {
    try { kind = await (await import("../engine/dlmmPro.js")).poolKind(e.pool); } catch { kind = null; }
  }
  return {
    win: pnl >= 0,
    unit: "usd",
    pair: e.pool_name || "?",
    kindLabel: kind === "pro" ? "DLMM PRO" : "DLMM",
    pnlUsd: pnl,
    pnlPct: Number.isFinite(pct) ? pct : 0,
    depositUsd: deposit != null && deposit > 0 ? deposit : null,
    exitValueUsd: deposit != null && deposit > 0 ? deposit + pnl : null,
    feesUsd: Number.isFinite(Number(e.fees_usd)) ? Number(e.fees_usd) : null,
    durationText: durationBetween(e.opened_at, e.closed_at),
    strategy: e.strategy ? strategyLabel(e.strategy) : null,
    // History keeps no bin count: show the size instead (hidden on a private card).
    binsLabel: priv ? "RESULT" : "SIZE",
    bins: priv ? (pnl >= 0 ? "WIN" : "LOSS") : Number(e.amount_sol) > 0 ? `${fmtNum(e.amount_sol, 4)} SOL` : null,
    exitLabel: "CLOSED",
    candles,
    entryTime: opened,
    exitTime: closed,
    entryPrice: opened && candles.length ? priceAt(candles, opened) : null,
    exitPrice: closed && candles.length ? priceAt(candles, closed) : null,
    rangeLow: null,
    rangeHigh: null,
    inRange: null,
    closedAt: e.closed_at ? `${e.closed_at.slice(0, 16).replace("T", " ")} UTC` : undefined,
    private: priv,
  };
}

/** Pure: caption under a history card (same shape as the live card caption). */
export function historyCaption(e, priv = false) {
  const pnl = Number(e.pnl_usd) || 0;
  const pct = `${Number(e.pnl_pct) >= 0 ? "+" : ""}${fmtNum(e.pnl_pct, 2)}%`;
  return [
    `${pnl < 0 ? "📉" : "📈"} <b>${esc(e.pool_name)}</b> · closed`,
    "────────────",
    priv ? `PnL       <b>${esc(pct)}</b>` : `PnL       <b>${esc(fmtUsd(pnl))} (${esc(pct)})</b>`,
    e.closed_at ? `Closed    ${esc(e.closed_at.slice(0, 16).replace("T", " "))} UTC` : null,
  ].filter(Boolean).join("\n");
}

async function sendHistoryCard(_msg, position) {
  const e = loadHistory().slice().reverse().find((x) => x.position === position);
  if (!e) return sendMessage("History entry not found, open 📜 History again.");
  try {
    const priv = isPrivate();
    const png = await renderPnlCard(await historyCardData(e, { priv }));
    if (!(await sendPhotoHtml(png, historyCaption(e, priv)))) await sendMessage("⚠️ Card failed.");
  } catch (err) {
    log("card_warn", `history card: ${err.message}`);
    await sendMessage("⚠️ Card failed.");
  }
  return null;
}

function togglePrivate(msg) {
  const s = getSession();
  s.data.privateMode = !s.data.privateMode;
  return showHistory(msg.messageId);
}

export function registerHistoryFlow({ commandHandlers, callbackHandlers }) {
  commandHandlers["/history"] = () => showHistory();
  callbackHandlers.push(
    { prefix: "hist", fn: (msg) => showHistory(msg.messageId) },
    { prefix: "hist:c", fn: (msg, a) => sendHistoryCard(msg, a) },
    { prefix: "hist:priv", fn: (msg) => togglePrivate(msg) },
  );
}
