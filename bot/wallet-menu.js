// 👛 Wallet menu: list saved wallets, switch, import (becomes active), remove active.
import {
  sendMessage, sendMessageWithButtons, sendHtmlWithButtons, editHtmlWithButtons, deleteMessage,
} from "../telegram.js";
import { listWallets, addWallet, useWallet, removeActiveWallet } from "../wallets.js";
import { getSession, resetSession } from "./session.js";

const MENU_ROW = [{ text: "⬅️ Menu", callback_data: "menu" }];
const short = (a) => `${a.slice(0, 4)}..${a.slice(-4)}`;
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

export function walletText() {
  const { active, wallets } = listWallets();
  const lines = [`👛 <b>Wallet</b> · ${wallets.length} saved`, "━━━━━━━━━━━━━━━━━━━━━━"];
  if (!wallets.length) lines.push("<i>Belum ada wallet. Tekan ➕ Add Wallet.</i>");
  wallets.forEach((a, i) => {
    const on = a === active;
    lines.push(`${on ? "✅" : "▫️"} <b>${i + 1}.</b> <code>${esc(a)}</code>${on ? " <i>(active)</i>" : ""}`);
  });
  lines.push(
    "----------------------------------------",
    "├ ✅ = active wallet: used for deployments, positions and history",
    "├ 🔀 Use N — make wallet N active",
    "├ ➕ Add — import another wallet (becomes active immediately)",
    "└ 🗑️ Remove — remove the active wallet from the bot (on-chain positions remain)",
    "",
    "💡 <i>History is stored per wallet: switching wallets also switches the displayed history.</i>",
  );
  return lines.join("\n");
}

export function walletButtons() {
  const { active, wallets } = listWallets();
  const rows = wallets
    .map((a, i) => ({ a, i }))
    .filter(({ a }) => a !== active)
    .map(({ a, i }) => [{ text: `🔀 Pakai ${i + 1} · ${short(a)}`, callback_data: `wal:use:${a}` }]);
  rows.push([{ text: "➕ Add Wallet", callback_data: "wal:add" }]);
  if (active) {
    rows.push([{ text: "🗑️ Remove Active Wallet", callback_data: `wal:rm:${active}` }]);
    rows.push([{ text: "💰 Balance", callback_data: "bal" }, { text: "📊 Positions", callback_data: "pos" }]);
  }
  rows.push(MENU_ROW);
  return rows;
}

export async function showWallets(messageId = null) {
  if (messageId) return editHtmlWithButtons(walletText(), messageId, walletButtons());
  return sendHtmlWithButtons(walletText(), walletButtons());
}

async function askImport(msg) {
  const prompt = await sendMessageWithButtons(
    "➕ Kirim private key wallet Solana (base58 atau array JSON).\n" +
    "Pesan berisi key langsung dihapus dari chat setelah diterima.",
    [[{ text: "❌ Batal", callback_data: "wal" }]],
  );
  const handler = async (text, incoming) => onKey(text, incoming, prompt?.result?.message_id);
  handler.acceptsSecret = true;
  getSession().awaitingText = handler;
  return null;
}

async function onKey(text, incoming, promptId) {
  // Remove the secret from the chat before anything else, success or not.
  await deleteMessage(incoming?.message_id);
  await deleteMessage(promptId);
  try {
    const { address, existed } = addWallet(text);
    resetSession();
    await sendMessage(existed ? `Wallet ${short(address)} sudah tersimpan, sekarang aktif.` : `✅ Wallet ${short(address)} diimpor dan aktif.`);
  } catch (e) {
    resetSession();
    await sendMessage(`❌ ${e.message}`);
  }
  return showWallets();
}

async function onUse(msg, address) {
  if (!useWallet(address)) await sendMessage("Wallet tidak ditemukan.");
  resetSession();
  return showWallets(msg.messageId);
}

async function onRemoveConfirm(msg, address) {
  const { active } = listWallets();
  if (address !== active) return showWallets(msg.messageId);
  return editHtmlWithButtons(
    `🗑️ Hapus wallet <code>${esc(address)}</code> dari bot?\n` +
    "Posisi on-chain tetap ada. Key wallet ini dihapus dari VPS.",
    msg.messageId,
    [[{ text: "✅ Hapus", callback_data: `wal:rmok:${address}` }, { text: "❌ Batal", callback_data: "wal" }]],
  );
}

async function onRemove(msg, address) {
  const removed = removeActiveWallet(address);
  resetSession();
  if (!removed) await sendMessage("Wallet aktif sudah berubah, tidak ada yang dihapus.");
  return showWallets(msg.messageId);
}

export function registerWalletFlow({ commandHandlers, callbackHandlers }) {
  commandHandlers["/wallet"] = () => showWallets();
  callbackHandlers.push(
    { prefix: "wal", fn: (msg) => { resetSession(); return showWallets(msg.messageId); } },
    { prefix: "wal:add", fn: askImport },
    { prefix: "wal:use", fn: onUse },
    { prefix: "wal:rm", fn: onRemoveConfirm },
    { prefix: "wal:rmok", fn: onRemove },
  );
}
