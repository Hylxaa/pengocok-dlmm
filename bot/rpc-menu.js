// 🌐 RPC menu: up to 10 RPCs, all used in rotation (round-robin + failover).
// Add accepts a full https URL or a Helius API key.
import { sendMessage, sendMessageWithButtons, sendHtmlWithButtons, editHtmlWithButtons, deleteMessage } from "../telegram.js";
import { listRpcs, addRpc, removeRpc, maskRpc, probeRpc, rpcStats, markHealthy, MAX_RPCS } from "../rpcs.js";
import { getSession, resetSession } from "./session.js";

const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

export function rpcText(health = null, now = Date.now()) {
  const { rpcs, envFallback, shared } = listRpcs();
  const lines = [`🌐 <b>RPC</b> · ${rpcs.length}/${MAX_RPCS} saved · 🔄 rolling`, "━━━━━━━━━━━━━━━━━━━━━━"];
  if (!rpcs.length) {
    lines.push(shared && envFallback ? "🔗 <i>Pakai RPC dari admin. Add RPC sendiri kalau mau ganti.</i>"
      : envFallback ? "<i>Belum ada RPC tersimpan. Sementara pakai RPC default dari VPS.</i>" : "<i>Belum ada RPC. Tekan ➕ Add RPC.</i>");
  }
  rpcs.forEach((r, i) => {
    const s = rpcStats(r.url);
    const h = health?.[r.id];
    const cooling = s.cooldownUntil > now;
    const icon = h ? (h.ok ? "🟢" : "🔴") : cooling ? "⏸️" : "🟢";
    const tag = h ? (h.ok ? ` · ${h.ms}ms` : ` · ${esc(h.error)}`) : cooling ? ` · cooldown (${esc(s.lastError)})` : "";
    const usage = s.ok || s.fail ? ` · ${s.ok} ok/${s.fail} fail` : "";
    lines.push(`${icon} <b>${i + 1}.</b> <code>${esc(maskRpc(r.url))}</code>${tag}${usage}`);
  });
  lines.push(
    "----------------------------------------",
    "├ 🔄 Semua RPC dipakai bergiliran tiap request (deploy, positions, balance, exit)",
    "├ ⏸️ RPC yang kena limit/error dilewati 30 detik, request pindah ke RPC berikutnya",
    `├ ➕ Add — tambah RPC (max ${MAX_RPCS}), langsung ikut rotasi setelah lolos tes`,
    "├ 🩺 Test — cek kecepatan semua RPC",
    "└ 🗑️ Remove — hapus RPC dari rotasi",
    "",
    "💡 <i>Kirim URL lengkap (https://...) atau API key Helius saja. Key tidak pernah ditampilkan.</i>",
  );
  return lines.join("\n");
}

export function rpcButtons() {
  const { rpcs } = listRpcs();
  const rows = [];
  const top = [];
  if (rpcs.length < MAX_RPCS) top.push({ text: "➕ Add RPC", callback_data: "rpc:add" });
  if (rpcs.length) top.push({ text: "🩺 Test", callback_data: "rpc:test" });
  if (top.length) rows.push(top);
  if (rpcs.length) rows.push([{ text: "🗑️ Remove RPC", callback_data: "rpc:rmlist" }]);
  rows.push([{ text: "⬅️ Menu", callback_data: "menu" }]);
  return rows;
}

export async function showRpcs(messageId = null, health = null) {
  if (messageId) return editHtmlWithButtons(rpcText(health), messageId, rpcButtons());
  return sendHtmlWithButtons(rpcText(health), rpcButtons());
}

async function askAdd() {
  const { rpcs } = listRpcs();
  if (rpcs.length >= MAX_RPCS) return sendMessage(`Maksimal ${MAX_RPCS} RPC. Hapus salah satu dulu.`);
  const prompt = await sendMessageWithButtons(
    "➕ Kirim URL RPC Solana (https://...) atau API key Helius.\nPesannya langsung dihapus dari chat setelah diterima.",
    [[{ text: "❌ Batal", callback_data: "rpc" }]],
  );
  const handler = async (text, incoming) => onInput(text, incoming, prompt?.result?.message_id);
  handler.acceptsRpc = true;
  getSession().awaitingText = handler;
  return null;
}

async function onInput(text, incoming, promptId) {
  // The URL usually carries an API key: remove it from the chat first.
  await deleteMessage(incoming?.message_id);
  await deleteMessage(promptId);
  resetSession();
  try {
    const r = await addRpc(text);
    await sendMessage(r.existed
      ? `RPC ${maskRpc(r.url)} sudah ada di rotasi.`
      : `✅ RPC ${maskRpc(r.url)} ditambah ke rotasi (${r.health.ms}ms).`);
  } catch (e) {
    await sendMessage(`❌ ${e.message}`);
  }
  return showRpcs();
}

async function onTest(msg) {
  const { rpcs } = listRpcs();
  const results = await Promise.all(rpcs.map(async (r) => {
    const h = await probeRpc(r.url);
    if (h.ok) markHealthy(r.url);
    return [r.id, h];
  }));
  return showRpcs(msg.messageId, Object.fromEntries(results));
}

async function onRemoveList(msg) {
  const { rpcs } = listRpcs();
  const rows = rpcs.map((r, i) => [{ text: `🗑️ ${i + 1} · ${maskRpc(r.url).split("/")[0]}`, callback_data: `rpc:rm:${r.id}` }]);
  rows.push([{ text: "⬅️ Kembali", callback_data: "rpc" }]);
  return editHtmlWithButtons("🗑️ Pilih RPC yang mau dihapus:", msg.messageId, rows);
}

async function onRemove(msg, id) {
  if (!removeRpc(id)) await sendMessage("RPC tidak ditemukan.");
  return showRpcs(msg.messageId);
}

export function registerRpcFlow({ commandHandlers, callbackHandlers }) {
  commandHandlers["/rpc"] = () => showRpcs();
  callbackHandlers.push(
    { prefix: "rpc", fn: (msg) => { resetSession(); return showRpcs(msg.messageId); } },
    { prefix: "rpc:add", fn: askAdd },
    { prefix: "rpc:test", fn: onTest },
    { prefix: "rpc:rmlist", fn: onRemoveList },
    { prefix: "rpc:rm", fn: onRemove },
  );
}
