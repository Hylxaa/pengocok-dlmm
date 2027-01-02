// 🪙 Tokens (Solana): tokens sitting in the wallet (leftovers that were never swapped), worth at
// least MIN_TOKEN_USD, with one-tap Swap all → SOL / → USDC. Reads token accounts straight from
// the RPC (Token + Token-2022), prices from Jupiter. SOL, wSOL and stables are not listed.
import { PublicKey } from "@solana/web3.js";
import { editHtmlWithButtons, sendHtmlWithButtons } from "../telegram.js";
import { getConnection, getWallet, swapToken } from "../engine/wallet.js";
import { getJupiterPrices, symbolOf } from "../engine/pnl.js";
import { shortAddr, txSteps } from "./format.js";
import { log } from "../logger.js";

export const MIN_TOKEN_USD = 0.3;
const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const SKIP = new Set([SOL_MINT, USDC_MINT, USDT_MINT]);
const PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
const TARGETS = { sol: { mint: SOL_MINT, label: "SOL" }, usdc: { mint: USDC_MINT, label: "USDC" } };

const esc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const busy = { on: false };

/** Pure: keep tokens worth >= min USD (no SOL / stables), biggest first. */
export function pickTokens(list, min = MIN_TOKEN_USD) {
  return (list || [])
    .filter((t) => !SKIP.has(t.mint) && t.raw > 0n && Number.isFinite(t.usd) && t.usd >= min)
    .sort((a, b) => b.usd - a.usd);
}

const fmtAmt = (v) => (v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(2)}K` : v >= 1 ? v.toFixed(2) : v.toPrecision(3));
const usd = (v) => `$${Number(v || 0).toFixed(2)}`;

/** Pure: the Tokens screen. */
export function tokensText(tokens, min = MIN_TOKEN_USD) {
  if (!tokens.length) return [`🪙 <b>Wallet Tokens</b> · min ${usd(min)}`, "────────────", `✨ Wallet clean · no tokens above ${usd(min)}`].join("\n");
  const total = tokens.reduce((a, t) => a + t.usd, 0);
  return [
    `🪙 <b>Wallet Tokens</b> · min ${usd(min)}`,
    "────────────",
    ...tokens.slice(0, 25).map((t, i) => `${i + 1}. <b>${esc(t.symbol)}</b>  ${fmtAmt(t.amount)}  ${usd(t.usd)}`),
    tokens.length > 25 ? `… +${tokens.length - 25} lagi` : null,
    "",
    `Total     <b>${usd(total)}</b>`,
  ].filter((l) => l != null).join("\n");
}

/** Every token account of the active wallet, grouped per mint, priced. */
async function readWalletTokens() {
  const owner = getWallet().publicKey;
  const conn = getConnection();
  const byMint = new Map();
  for (const program of PROGRAMS) {
    const res = await conn.getParsedTokenAccountsByOwner(owner, { programId: new PublicKey(program) }, "confirmed");
    for (const a of res.value) {
      const info = a.account.data?.parsed?.info;
      const amt = info?.tokenAmount;
      if (!info?.mint || !amt) continue;
      const raw = BigInt(amt.amount || "0");
      if (raw <= 0n) continue;
      const prev = byMint.get(info.mint) || { mint: info.mint, raw: 0n, decimals: amt.decimals };
      prev.raw += raw;
      byMint.set(info.mint, prev);
    }
  }
  const mints = [...byMint.keys()].filter((m) => !SKIP.has(m));
  const prices = {};
  for (let i = 0; i < mints.length; i += 30) Object.assign(prices, await getJupiterPrices(mints.slice(i, i + 30)));
  return mints.map((m) => {
    const t = byMint.get(m);
    const amount = Number(t.raw) / 10 ** t.decimals;
    const px = Number(prices[m]);
    return { ...t, amount, usd: Number.isFinite(px) ? amount * px : NaN, symbol: symbolOf(m) || shortAddr(m) };
  });
}

async function show(msg, html, buttons) {
  if (msg?.messageId && !msg.isPhoto && (await editHtmlWithButtons(html, msg.messageId, buttons))) return null;
  return sendHtmlWithButtons(html, buttons);
}

const listButtons = (has) => [
  // ⚡ works like a zap: one tap sells, no confirm screen (bos).
  ...(has ? [[{ text: "⚡ Swap all → SOL", callback_data: "tok:go:sol" }, { text: "⚡ Swap all → USDC", callback_data: "tok:go:usdc" }]] : []),
  [{ text: "🔄 Refresh", callback_data: "tok" }, { text: "⬅️ Menu", callback_data: "menu" }],
];

async function showTokens(msg) {
  if (msg?.messageId && !msg.isPhoto) await editHtmlWithButtons("⏳ Scanning wallet…", msg.messageId, []).catch(() => null);
  try {
    const tokens = pickTokens(await readWalletTokens());
    return show(msg, tokensText(tokens), listButtons(tokens.length > 0));
  } catch (e) {
    log("tokens_warn", `scan: ${e.message}`);
    return show(msg, `⚠️ Scan failed: ${esc(e.message).slice(0, 200)}`, listButtons(false));
  }
}

async function confirmSwap(msg, to) {
  const target = TARGETS[to];
  if (!target) return showTokens(msg);
  const tokens = pickTokens(await readWalletTokens()).filter((t) => t.mint !== target.mint);
  if (!tokens.length) return show(msg, tokensText([]), listButtons(false));
  const total = tokens.reduce((a, t) => a + t.usd, 0);
  const html = [
    `⚡ <b>Swap all → ${target.label}</b>`,
    "────────────",
    `Tokens    <b>${tokens.length}</b> (${esc(tokens.slice(0, 6).map((t) => t.symbol).join(", "))}${tokens.length > 6 ? ", …" : ""})`,
    `Value     <b>${usd(total)}</b>`,
    "",
    `Sells every token above ${usd(MIN_TOKEN_USD)} to ${target.label} · Jupiter`,
  ].join("\n");
  return show(msg, html, [[{ text: "✅ Konfirmasi", callback_data: `tok:go:${to}` }, { text: "⬅️ Kembali", callback_data: "tok" }]]);
}

async function doSwapAll(msg, to) {
  const target = TARGETS[to];
  if (!target) return showTokens(msg);
  if (busy.on) return sendHtmlWithButtons("⏳ Swap in progress, please wait.", []);
  busy.on = true;
  try {
    if (msg?.messageId) await editHtmlWithButtons(`⏳ Swap all → ${target.label}…`, msg.messageId, []).catch(() => null);
    // Fresh balances right before selling: the full raw balance of each token, nothing guessed.
    const tokens = pickTokens(await readWalletTokens()).filter((t) => t.mint !== target.mint);
    const sold = [], failed = [], steps = [];
    for (const t of tokens) {
      try {
        const r = await swapToken({ input_mint: t.mint, output_mint: target.mint, amount: 0, amount_raw: t.raw.toString() });
        if (r?.success) { sold.push(t.symbol); steps.push([t.symbol, r.tx]); }
        else failed.push(`${t.symbol}: ${r?.error || "unknown"}`);
      } catch (e) {
        failed.push(`${t.symbol}: ${e.message}`);
      }
    }
    const html = [
      `${sold.length ? "✅" : "⚠️"} <b>Swap all ${sold.length ? "success" : "failed"}</b> · → ${target.label}`,
      "────────────",
      sold.length ? `Sold      <b>${esc(sold.join(", "))}</b>` : null,
      ...failed.map((f) => `⚠️ ${esc(f).slice(0, 160)}`),
      !tokens.length ? "Nothing to swap." : null,
      txSteps(steps),
    ].filter(Boolean).join("\n");
    return show(msg, html, [[{ text: "🪙 Tokens", callback_data: "tok" }, { text: "⬅️ Menu", callback_data: "menu" }]]);
  } finally {
    busy.on = false;
  }
}

export function registerTokensFlow({ commandHandlers, callbackHandlers }) {
  commandHandlers["/tokens"] = () => showTokens(null);
  callbackHandlers.push(
    { prefix: "tok", fn: (msg) => showTokens(msg) },
    { prefix: "tok:cf", fn: (msg, a) => confirmSwap(msg, a) },
    { prefix: "tok:go", fn: (msg, a) => doSwapAll(msg, a) },
  );
}
