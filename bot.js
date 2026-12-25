import "dotenv/config";
import { log } from "./logger.js";
import {
  startPolling, sendMessage, sendMessageWithButtons,
  editMessageWithButtons, answerCallbackQuery, deleteMessage,
  sendHtmlWithReplyKeyboard, HOME_LABEL, POSITIONS_LABEL,
} from "./telegram.js";
import { getSession, resetSession } from "./bot/session.js";
import { getWalletBalances } from "./engine/wallet.js";
import { getActiveBin } from "./engine/dlmm.js";
import { getActiveColumnPro } from "./engine/dlmmPro.js";
import { loadPositions, setAlerted } from "./store.js";
import { fmtNum, fmtUsd, shortAddr } from "./bot/format.js";
import { registerDeployFlow, looksLikeMint, handleMintPaste } from "./bot/deploy.js";
import { registerPositionsFlow, showPositions } from "./bot/positions.js";
import { registerSettingsFlow } from "./bot/settings.js";
import { registerHistoryFlow } from "./bot/history.js";
import { registerWalletFlow } from "./bot/wallet-menu.js";
import { registerRpcFlow } from "./bot/rpc-menu.js";
import { registerFlipFlow, startAutoFlipLoop } from "./bot/flip-menu.js";
import { startCloseWatch } from "./bot/close-watch.js";
import { looksLikeRpcInput } from "./rpcs.js";
import { activeAddress, looksLikeSecretKey } from "./wallets.js";
import { setWalletScope } from "./store.js";

setWalletScope(() => activeAddress());

// ─── Env guard ───────────────────────────────────────────────────
for (const key of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"]) {
  if (!process.env[key]) {
    console.error(`Missing required env: ${key} (lihat .env.example)`);
    process.exit(1);
  }
}

// ─── Menu ────────────────────────────────────────────────────────
const MENU_BUTTONS = [
  [{ text: "🚀 Deploy", callback_data: "dep" }, { text: "📊 Positions", callback_data: "pos" }],
  [{ text: "💰 Balance", callback_data: "bal" }, { text: "📜 History", callback_data: "hist" }],
  [{ text: "👛 Wallet", callback_data: "wal" }, { text: "🌐 RPC", callback_data: "rpc" }],
  [{ text: "⚙️ Settings", callback_data: "set" }],
];

// Shows the persistent 🏠 Home / 📊 Positions keyboard under the chat input.
async function installReplyKeyboard(text = "⌨️ Shortcut 🏠 Home dan 📊 Positions aktif di bawah kolom chat.") {
  return sendHtmlWithReplyKeyboard(text);
}

export async function mainMenu(messageId = null) {
  resetSession();
  const text = "Manual DLMM Bot — pilih aksi:";
  if (messageId) return editMessageWithButtons(text, messageId, MENU_BUTTONS);
  return sendMessageWithButtons(text, MENU_BUTTONS);
}

async function showBalance(messageId = null) {
  const b = await getWalletBalances({});
  const tokens = (b.tokens || [])
    .filter((t) => (t.usd ?? 0) >= 0.01)
    .map((t) => `  ${t.symbol || shortAddr(t.mint)}: ${fmtNum(t.balance)} (${fmtUsd(t.usd ?? 0)})`)
    .join("\n");
  const text = [
    `💰 Wallet ${shortAddr(b.wallet)}`,
    `SOL: ${fmtNum(b.sol)} (${fmtUsd(b.sol_usd)})`,
    `USDC: ${fmtNum(b.usdc)}`,
    tokens ? `Tokens:\n${tokens}` : null,
    `Total: ${fmtUsd(b.total_usd)}`,
    b.error ? `⚠️ ${b.error}` : null,
  ].filter(Boolean).join("\n");
  const buttons = [[{ text: "⬅️ Menu", callback_data: "menu" }]];
  if (messageId) return editMessageWithButtons(text, messageId, buttons);
  return sendMessageWithButtons(text, buttons);
}

// ─── Router ──────────────────────────────────────────────────────
// Flow modules (deploy/positions/settings) mendaftarkan handler di kedua registry ini.
export const commandHandlers = {
  "/start": async () => { await installReplyKeyboard(); return mainMenu(); },
  "/menu": () => mainMenu(),
  "/balance": () => showBalance(),
  "/cancel": async () => { resetSession(); await sendMessage("Dibatalkan."); return mainMenu(); },
};

export const callbackHandlers = [
  { prefix: "menu", fn: async (msg) => {
    // A photo (pool card) cannot be edited into text: drop it and send the menu fresh.
    if (msg.isPhoto) { await deleteMessage(msg.messageId).catch(() => null); return mainMenu(); }
    return mainMenu(msg.messageId);
  } },
  { prefix: "bal", fn: (msg) => showBalance(msg.messageId) },
  { prefix: "cancel", fn: async (msg) => { resetSession(); return mainMenu(msg.messageId); } },
];

registerDeployFlow({ commandHandlers, callbackHandlers, mainMenu });
registerPositionsFlow({ commandHandlers, callbackHandlers, mainMenu });
registerSettingsFlow({ commandHandlers, callbackHandlers });
registerHistoryFlow({ commandHandlers, callbackHandlers });
registerWalletFlow({ commandHandlers, callbackHandlers });
registerRpcFlow({ commandHandlers, callbackHandlers });
registerFlipFlow({ commandHandlers, callbackHandlers });

const WALLET_REQUIRED = "Wallet belum diimpor. Buka 👛 Wallet → ➕ Add Wallet dulu.";
const walletlessCommands = new Set(["/start", "/menu", "/settings", "/history", "/cancel", "/wallet", "/rpc"]);
const walletlessCallbacks = new Set(["menu", "set", "hist", "cancel"]);
const walletless = (prefix) => walletlessCallbacks.has(prefix) || prefix.startsWith("set:") || prefix === "wal" || prefix.startsWith("wal:") || prefix === "rpc" || prefix.startsWith("rpc:");
const walletConfigured = () => Boolean(activeAddress());

async function onMessage(msg) {
  try {
    if (msg.isCallback) {
      const data = msg.callbackData;
      // longest-prefix match agar "pos:exit" tidak tertangkap "pos"
      const match = callbackHandlers
        .filter((h) => data === h.prefix || data.startsWith(h.prefix + ":"))
        .sort((a, b) => b.prefix.length - a.prefix.length)[0];
      // Handlers flagged answersCallback reply with their own toast text.
      if (!match?.answersCallback) await answerCallbackQuery(msg.callbackQueryId);
      if (match) {
        if (!walletConfigured() && !walletless(match.prefix)) {
          if (match.answersCallback) await answerCallbackQuery(msg.callbackQueryId);
          return await sendMessage(WALLET_REQUIRED);
        }
        const arg = data === match.prefix ? null : data.slice(match.prefix.length + 1);
        const out = await match.fn(msg, arg);
        if (match.answersCallback) await answerCallbackQuery(msg.callbackQueryId, out?.toast || "");
      }
      return;
    }
    const text = (msg.text || "").trim();
    // Taps on the keyboard under the chat input.
    if (text === HOME_LABEL) return await mainMenu();
    if (text === POSITIONS_LABEL) {
      if (!walletConfigured()) return await sendMessage(WALLET_REQUIRED);
      resetSession();
      return await showPositions();
    }
    const cmd = text.split(/\s+/)[0].toLowerCase();
    if (Object.hasOwn(commandHandlers, cmd)) {
      if (!walletConfigured() && !walletlessCommands.has(cmd)) return await sendMessage(WALLET_REQUIRED);
      return await commandHandlers[cmd](msg);
    }
    const session = getSession();
    // A private key pasted outside the import prompt: delete it, never store it.
    if (looksLikeSecretKey(text) && !session.awaitingText?.acceptsSecret) {
      session.awaitingText = null;
      await deleteMessage(msg.message_id);
      return await sendMessage("⚠️ Itu kelihatan seperti private key, pesannya sudah dihapus. Untuk impor, pakai 👛 Wallet → ➕ Add Wallet.");
    }
    // An RPC URL/key pasted outside the Add RPC prompt: delete it (it usually carries an API key).
    if (looksLikeRpcInput(text) && !session.awaitingText?.acceptsRpc) {
      await deleteMessage(msg.message_id);
      return await sendMessage("⚠️ Itu kelihatan seperti RPC/API key, pesannya sudah dihapus. Untuk menambah, pakai 🌐 RPC → ➕ Add RPC.");
    }
    if (session.awaitingText) {
      const handler = session.awaitingText;
      if (msg.photoFileId && !handler.acceptsPhoto) return await sendMessage("Foto diabaikan. Untuk ganti background card: ⚙️ Settings → 🖼️ Card background.");
      session.awaitingText = null;
      return await handler(text, msg);
    }
    if (msg.photoFileId) return await sendMessage("Untuk ganti background card: ⚙️ Settings → 🖼️ Card background, lalu kirim fotonya.");
    // Auto-detect: paste CA/mint token kapan saja -> langsung mulai deploy flow
    if (looksLikeMint(text)) {
      if (!walletConfigured()) return await sendMessage(WALLET_REQUIRED);
      await sendMessage("🔍 Token mint terdeteksi — mencari pool DLMM…");
      return await handleMintPaste(text);
    }
    return await mainMenu();
  } catch (e) {
    log("bot_error", e.stack || e.message);
    await sendMessage(`⚠️ Error: ${e.message}`).catch(() => null);
  }
}

// ─── Alert out-of-range (notifikasi saja, TANPA aksi otomatis) ───
const ALERT_INTERVAL_MS = 120_000;

async function checkOutOfRange() {
  for (const p of loadPositions()) {
    try {
      // Pro positions store tick columns as min/max_bin; the active column comes from the Pro pool.
      const ab = p.kind === "pro" ? await getActiveColumnPro({ pool_address: p.pool }) : await getActiveBin({ pool_address: p.pool });
      // A fresh single-sided Pro deploy ends right under the active column: that column still counts as in range.
      const out = ab.binId < p.min_bin || ab.binId > p.max_bin + (p.kind === "pro" ? 1 : 0);
      if (out && !p.alerted) {
        setAlerted(p.position, true);
        await sendMessage(
          `🔴 OUT OF RANGE: ${p.pool_name}\n` +
          `Active bin ${ab.binId} di luar [${p.min_bin}, ${p.max_bin}].\n` +
          `Buka 📊 Positions untuk claim/exit. (Tidak ada aksi otomatis.)`);
      } else if (!out && p.alerted) {
        setAlerted(p.position, false);
        await sendMessage(`🟢 Kembali in-range: ${p.pool_name}`);
      }
    } catch (e) {
      log("alert_error", `${p.position}: ${e.message}`);
    }
  }
}

setInterval(() => { if (walletConfigured()) checkOutOfRange().catch(() => null); }, ALERT_INTERVAL_MS);

// ─── Start ───────────────────────────────────────────────────────
log("bot", "Manual DLMM bot starting…");
startPolling(onMessage);
startAutoFlipLoop();
startCloseWatch();
await installReplyKeyboard("🤖 Manual DLMM bot online. Tap 🏠 Home atau 📊 Positions di bawah.");
