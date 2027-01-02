import "dotenv/config";
import { log } from "./logger.js";
import {
  startPolling, sendMessage, sendMessageWithButtons,
  editMessageWithButtons, answerCallbackQuery, deleteMessage, busyActions, ackUpdates, stopPolling,
  sendHtmlWithReplyKeyboard, HOME_LABEL, POSITIONS_LABEL, SETTINGS_LABEL, setPreRoute,
} from "./telegram.js";
import { hubEnabled, routeUpdate, getMode, setMode, forwardToEvm, setEvmEngine, evmPending, HUB_BUTTONS, HUB_TEXT, replyKeyboard } from "./bot/hub.js";
import { canRestart, restartScreen } from "./bot/restart.js";
import { startEvmEngine } from "./pulse-evm.js";
import { getSession, resetSession } from "./bot/session.js";
import { getWalletBalances } from "./engine/wallet.js";
import { checkOutOfRange } from "./bot/range-alert.js";
import { fmtNum, fmtUsd, shortAddr } from "./bot/format.js";
import { registerDeployFlow, looksLikeMint, handleMintPaste } from "./bot/deploy.js";
import { registerPositionsFlow, showPositions } from "./bot/positions.js";
import { registerSettingsFlow } from "./bot/settings.js";
import { registerHistoryFlow } from "./bot/history.js";
import { registerWalletFlow } from "./bot/wallet-menu.js";
import { registerRpcFlow } from "./bot/rpc-menu.js";
import { registerTokensFlow } from "./bot/tokens-menu.js";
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
  [{ text: "⚙️ Settings", callback_data: "set" }, { text: "🪙 Tokens", callback_data: "tok" }],
];
// Pulse LP: one bot for Solana + EVM. The Solana menu gets a way to the EVM engine.
// Multi-user: the admin's worker (PULSE_ADMIN=1) also shows 👥 Access (handled by the gateway).
const ADMIN_ROW = process.env.PULSE_ADMIN === "1" ? [[{ text: "👥 Access", callback_data: "acc" }]] : [];
const RESTART_ROW = canRestart() ? [[{ text: "🔄 Restart bot", callback_data: "hub:rst" }]] : [];
const menuButtons = () => [
  ...MENU_BUTTONS,
  ...(hubEnabled() ? [[{ text: "🔀 Switch ke ⟠ EVM", callback_data: "hub:tog" }]] : []),
  ...ADMIN_ROW,
  ...RESTART_ROW,
];

async function restartBot(msg, arg) {
  const back = hubEnabled() && getMode() === "evm" ? "hub:evm" : "menu";
  const busy = busyActions() + evmPending();
  if (arg !== "go" || busy > 0) {
    const s = restartScreen({ busy: arg === "go" ? busy : 0, back });
    return editMessageWithButtons(s.text, msg.messageId, s.buttons);
  }
  await editMessageWithButtons("🔄 Restarting… back in ~15s", msg.messageId, []).catch(() => null);
  log("bot", "restart requested from the menu");
  stopPolling();
  await ackUpdates();
  setTimeout(() => process.exit(0), 300);
  return null;
}

// Shows the persistent 🏠 Home / 📊 Positions keyboard under the chat input.
async function installReplyKeyboard(text = "⌨️ Shortcut 🏠 Home, 📊 Positions dan ⚙️ Settings aktif di bawah kolom chat.") {
  return hubEnabled() ? sendHtmlWithReplyKeyboard(text, replyKeyboard(getMode())) : sendHtmlWithReplyKeyboard(text);
}

export async function mainMenu(messageId = null) {
  resetSession();
  const text = "⚡ Pulse LP · ◎ Solana — pilih aksi:";
  if (messageId) return editMessageWithButtons(text, messageId, menuButtons());
  return sendMessageWithButtons(text, menuButtons());
}

// ─── Hub routing (Solana ⇄ EVM) ──────────────────────────────────
async function showPicker(messageId = null) {
  resetSession();
  if (messageId) return editMessageWithButtons(HUB_TEXT, messageId, HUB_BUTTONS);
  return sendMessageWithButtons(HUB_TEXT, HUB_BUTTONS);
}

// Slash commands of the Solana menu, mapped to the EVM bot's names.
const EVM_COMMANDS = { "/positions": "/list", "/deploy": "/add", "/balance": "/wallet" };
let evmLane = Promise.resolve();

function forwardEvm(update) {
  const text = update.message?.text;
  const cmd = text?.trim().split(/\s+/)[0].toLowerCase();
  if (cmd && EVM_COMMANDS[cmd]) update = { ...update, message: { ...update.message, text: EVM_COMMANDS[cmd] } };
  evmLane = evmLane.then(() => forwardToEvm(update)).catch(async (e) => {
    log("hub_error", `forward: ${e.message}`);
    const cq = update.callback_query;
    if (cq) await answerCallbackQuery(cq.id, "⚠️ EVM engine lagi off").catch(() => null);
    else await sendMessage("⚠️ EVM engine lagi off, cek log bot.").catch(() => null);
  });
}

// Chain switch, from the keyboard toggle or the menu button. The keyboard label can only be
// changed by a new message, so a short "Chain: X" notice carries the new keyboard; the previous
// notice and the tap itself are deleted so the chat does not fill up.
let lastSwitchNotice = null;
async function switchChain(update, evm) {
  const cq = update.callback_query;
  if (cq) {
    await answerCallbackQuery(cq.id, evm ? "⟠ Chain: EVM" : "◎ Chain: Solana").catch(() => null);
    await deleteMessage(cq.message?.message_id).catch(() => null);
  } else {
    await deleteMessage(update.message?.message_id).catch(() => null);
  }
  if (lastSwitchNotice) await deleteMessage(lastSwitchNotice).catch(() => null);
  const sent = await installReplyKeyboard(evm ? "⟠ Chain: <b>EVM</b>" : "◎ Chain: <b>Solana</b>");
  lastSwitchNotice = sent?.result?.message_id ?? null;
  if (!evm) return mainMenu();
  const base = cq ? { chat: cq.message.chat, from: cq.from, message_id: cq.message.message_id } : update.message;
  forwardEvm({ update_id: update.update_id, message: { ...base, date: Math.floor(Date.now() / 1000), text: "/evm", entities: [{ type: "bot_command", offset: 0, length: 4 }] } });
}

setPreRoute((update) => {
  if (!hubEnabled()) return false;
  const r = routeUpdate(update, getMode());
  if (r.mode) setMode(r.mode);
  const cq = update.callback_query;
  if (r.to === "evm") { forwardEvm(r.update); return true; }
  if (r.to === "toggle") {
    switchChain(update, r.mode === "evm").catch((e) => log("hub_error", `toggle: ${e.message}`));
    return true;
  }
  if (r.to === "picker") {
    if (cq) answerCallbackQuery(cq.id).catch(() => null);
    (r.keyboard ? installReplyKeyboard() : Promise.resolve())
      .then(() => showPicker(r.edit ? cq?.message?.message_id : null))
      .catch((e) => log("hub_error", `picker: ${e.message}`));
    return true;
  }
  if (r.menu) {
    if (cq) answerCallbackQuery(cq.id).catch(() => null);
    mainMenu(cq?.message?.message_id ?? null).catch((e) => log("hub_error", `menu: ${e.message}`));
    return true;
  }
  return false;
});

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
  "/start": async () => {
    await installReplyKeyboard();
    return mainMenu();
  },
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
  ...(canRestart() ? [{ prefix: "hub:rst", fn: (msg, arg) => restartBot(msg, arg) }] : []),
];

registerDeployFlow({ commandHandlers, callbackHandlers, mainMenu });
registerPositionsFlow({ commandHandlers, callbackHandlers, mainMenu });
registerSettingsFlow({ commandHandlers, callbackHandlers });
registerHistoryFlow({ commandHandlers, callbackHandlers });
registerWalletFlow({ commandHandlers, callbackHandlers });
registerRpcFlow({ commandHandlers, callbackHandlers });
registerTokensFlow({ commandHandlers, callbackHandlers });
registerFlipFlow({ commandHandlers, callbackHandlers });

const WALLET_REQUIRED = "Wallet belum diimpor. Buka 👛 Wallet → ➕ Add Wallet dulu.";
const walletlessCommands = new Set(["/start", "/menu", "/settings", "/history", "/cancel", "/wallet", "/rpc"]);
const walletlessCallbacks = new Set(["menu", "set", "hist", "cancel"]);
const walletless = (prefix) => walletlessCallbacks.has(prefix) || prefix === "hub:rst" || prefix.startsWith("set:") || prefix === "wal" || prefix.startsWith("wal:") || prefix === "rpc" || prefix.startsWith("rpc:");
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
      if (!match?.answersCallback && !msg.answered) await answerCallbackQuery(msg.callbackQueryId);
      if (match) {
        if (!walletConfigured() && !walletless(match.prefix)) {
          if (match.answersCallback) await answerCallbackQuery(msg.callbackQueryId);
          return await sendMessage(WALLET_REQUIRED);
        }
        const arg = data === match.prefix ? null : data.slice(match.prefix.length + 1);
        const out = await match.fn(msg, arg);
        if (match.answersCallback && !msg.answered) await answerCallbackQuery(msg.callbackQueryId, out?.toast || "");
      }
      return;
    }
    const text = (msg.text || "").trim();
    // Taps on the keyboard under the chat input.
    if (text === HOME_LABEL) return await mainMenu();
    if (text === SETTINGS_LABEL) { resetSession(); return await commandHandlers["/settings"](msg); }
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

setInterval(() => { if (walletConfigured()) checkOutOfRange().catch(() => null); }, ALERT_INTERVAL_MS);

// ─── Start ───────────────────────────────────────────────────────
log("bot", "Pulse LP starting…");
// EVM engine runs inside this process (evm/). If it fails to start, Solana keeps working.
try {
  const evm = await startEvmEngine();
  if (evm) setEvmEngine(evm);
} catch (e) {
  log("evm_error", `EVM engine off: ${e.message}`);
}
startPolling(onMessage);
startAutoFlipLoop();
startCloseWatch();
await installReplyKeyboard("⚡ Pulse LP online. Tap 🏠 Home atau 📊 Positions di bawah.");
