import { customLabel } from "./custom-strat.js";
export function shortAddr(a) {
  if (!a || a.length < 9) return String(a || "");
  return `${a.slice(0, 4)}..${a.slice(-4)}`;
}

export function fmtNum(n, dp = 4) {
  const v = Number(n);
  if (!Number.isFinite(v)) return "-";
  return String(Number(v.toFixed(dp)));
}

export function fmtUsd(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return "-";
  const sign = v < 0 ? "-" : "";
  return `${sign}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export const solscanTx = (sig) => `https://solscan.io/tx/${sig}`;
export const solscanAccount = (addr) => `https://solscan.io/account/${addr}`;

const escAttr = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
/** HTML link with a short label instead of the full Solscan URL. */
export const txLink = (sig, label = "tx") => `<a href="${escAttr(solscanTx(sig))}">${escAttr(label)}</a>`;
/**
 * One tidy tx line for a multi-step action: each step gets ONE short link (its last tx).
 *   txSteps([["exit", [sig1, sig2]], ["sell", sig3]]) -> "Tx: exit · sell"
 */
export function txSteps(steps) {
  const parts = (steps || [])
    .map(([label, sigs]) => [label, [].concat(sigs || []).filter(Boolean).at(-1)])
    .filter(([, sig]) => sig)
    .map(([label, sig]) => txLink(sig, label));
  return parts.length ? `Tx: ${parts.join(" · ")}` : null;
}

/**
 * One short link for an action, even when it took several txs (the SDK splits big actions):
 * the last tx is the one that finished it. "Tx: tx". null when none.
 */
export function txLine(sigs) {
  const last = (sigs || []).filter(Boolean).at(-1);
  return last ? `Tx: ${txLink(last)}` : null;
}

const STRATEGY_LABELS = { spot: "Spot", bid_ask: "Bid-Ask", curve: "Curve", wave: "Wave" };
export const strategyLabel = (s) => STRATEGY_LABELS[s] || customLabel(s) || s;
