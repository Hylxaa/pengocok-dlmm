// Pulse LP gateway: the only process with the real bot token.
// - polls Telegram, drops everything that is not a private DM from an allowed ID (no reply at all)
// - queues each update for its owner's worker (per-user process, served over a Unix socket)
// - runs the admin-only 👥 Access menu (add / remove Telegram IDs)
// Env: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (admin), GW_STATE_DIR, GW_SOCKET.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { inboundOwner, createRateLimiter, fileIdsOf, isTelegramId, presence } from "./policy.js";
import { createAccessStore } from "./access.js";
import { createQueues } from "./queues.js";
import { startWorkerApi } from "./worker-api.js";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN = process.env.TELEGRAM_CHAT_ID;
const DIR = process.env.GW_STATE_DIR || "/var/lib/pulse-lp-gw";
const SOCKET = process.env.GW_SOCKET || "/run/pulse-lp-gw/gw.sock";
const API = `https://api.telegram.org/bot${TOKEN}`;
if (!TOKEN || !isTelegramId(ADMIN)) {
  console.error("gateway: TELEGRAM_BOT_TOKEN and numeric TELEGRAM_CHAT_ID are required");
  process.exit(1);
}

const log = (() => {
  let last = 0, burst = 0;
  return (line) => {
    const now = Date.now();
    if (now - last > 60_000) { last = now; burst = 0; }
    if (++burst > 30) return; // never let a flood fill the journal
    console.log(`[gw] ${line}`);
  };
})();

fs.mkdirSync(path.join(DIR, "keys"), { recursive: true, mode: 0o700 });
const access = createAccessStore(DIR, ADMIN);
access.init();
const queues = createQueues();
const limit = createRateLimiter({ max: 30, windowMs: 10_000 });
const filePaths = new Map(); // userId -> Set(file_path)

// ─── last activity per user (👥 Access 🟢 / ⚫), saved so a restart keeps it ───
const SEEN_FILE = path.join(DIR, "last-seen.json");
const lastSeen = new Map();
try {
  for (const [id, t] of Object.entries(JSON.parse(fs.readFileSync(SEEN_FILE, "utf8")))) {
    if (isTelegramId(id) && Number.isFinite(t)) lastSeen.set(id, t);
  }
} catch {}
let seenDirty = false;
function markSeen(id) { lastSeen.set(String(id), Date.now()); seenDirty = true; }
setInterval(() => {
  if (!seenDirty) return;
  seenDirty = false;
  const keep = Object.fromEntries([...lastSeen].filter(([id]) => access.allowed(id)));
  try { fs.writeFileSync(SEEN_FILE, JSON.stringify(keep), { mode: 0o600 }); } catch {}
}, 30_000).unref();

// ─── worker keys (random per user; the worker never sees the real token) ───
const keyFile = (id) => path.join(DIR, "keys", `${id}.key`);
function ensureKey(id) {
  if (!fs.existsSync(keyFile(id))) fs.writeFileSync(keyFile(id), randomBytes(32).toString("base64url"), { mode: 0o600 });
}
const keyCache = new Map();
function keyOf(id) {
  if (!keyCache.has(id)) {
    try { keyCache.set(id, fs.readFileSync(keyFile(id), "utf8").trim()); } catch { return null; }
  }
  return keyCache.get(id);
}
function dropKey(id) { keyCache.delete(id); try { fs.unlinkSync(keyFile(id)); } catch {} }
for (const id of access.allIds()) ensureKey(id);

// ─── Telegram (real token) ───
const telegram = {
  async call(method, params, form) {
    const res = await fetch(`${API}/${method}`, form
      ? { method: "POST", body: form, signal: AbortSignal.timeout(60_000) }
      : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params || {}), signal: AbortSignal.timeout(60_000) });
    return res.json();
  },
  file: (fp) => fetch(`https://api.telegram.org/file/bot${TOKEN}/${fp}`, { signal: AbortSignal.timeout(60_000) }),
};

// ─── 👥 Access (admin only, handled here, never by a worker) ───
const pending = { addUntil: 0, msgId: null };
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
function accessView() {
  const users = access.users();
  const lines = ["👥 <b>Access</b>", "────────────", `Admin     <code>${ADMIN}</code>`];
  if (!users.length) lines.push("No users yet.");
  for (const u of users) {
    const p = presence(lastSeen.get(u.id));
    lines.push(`${p.dot} <code>${u.id}</code>${u.label ? ` · ${esc(u.label)}` : ""}${u.sharedRpc ? " · 🌐 Shared RPC" : ""}`);
    lines.push(`   <i>${p.label}</i>`);
  }
  const online = users.filter((u) => presence(lastSeen.get(u.id)).dot === "🟢").length;
  lines.push("", `<i>${users.length}/9 users · ${online} active now · ✅ = uses your RPC, no setup needed</i>`);
  const rows = [[{ text: "➕ Add ID", callback_data: "acc:add" }]];
  for (const u of users) {
    const name = u.label || u.id;
    rows.push([
      { text: `${u.sharedRpc ? "✅" : "⬜"} Shared RPC · ${name}`, callback_data: `acc:rpc:${u.id}` },
      { text: "🗑", callback_data: `acc:rm:${u.id}` },
    ]);
  }
  rows.push([{ text: "🔄 Refresh", callback_data: "acc:back" }, { text: "⬅️ Menu", callback_data: "menu" }]);
  return { text: lines.join("\n"), rows };
}
async function showAccess(messageId) {
  const v = accessView();
  const p = { chat_id: Number(ADMIN), text: v.text, parse_mode: "HTML", reply_markup: { inline_keyboard: v.rows } };
  if (messageId) {
    const r = await telegram.call("editMessageText", { ...p, message_id: messageId });
    if (r?.ok || /not modified/.test(r?.description || "")) return;
  }
  await telegram.call("sendMessage", p);
}
const say = (text, rows) => telegram.call("sendMessage", { chat_id: Number(ADMIN), text, parse_mode: "HTML", ...(rows ? { reply_markup: { inline_keyboard: rows } } : {}) });

/** Returns true when the gateway consumed the admin update. */
async function adminUpdate(update) {
  const cq = update.callback_query;
  if (cq) {
    const d = cq.data;
    if (d !== "acc" && !d.startsWith("acc:")) return false;
    telegram.call("answerCallbackQuery", { callback_query_id: cq.id }).catch(() => null);
    const mid = cq.message.message_id;
    if (d === "acc") return showAccess(mid).then(() => true);
    if (d === "acc:add") {
      pending.addUntil = Date.now() + 120_000;
      const r = await telegram.call("editMessageText", {
        chat_id: Number(ADMIN), message_id: mid, parse_mode: "HTML",
        text: "➕ <b>Add ID</b>\nSend a Telegram user ID, label optional.\n<code>123456789 jhon</code>",
        reply_markup: { inline_keyboard: [[{ text: "⬅️ Back", callback_data: "acc:back" }]] },
      });
      pending.msgId = r?.result?.message_id || mid;
      return true;
    }
    if (d === "acc:back") { pending.addUntil = 0; return showAccess(mid).then(() => true); }
    let m = d.match(/^acc:rpc:(\d{5,15})$/);
    if (m) {
      const cur = access.users().find((u) => u.id === m[1]);
      if (cur) { const on = access.setSharedRpc(m[1], !cur.sharedRpc); log(`shared rpc ${on ? "on" : "off"} ${m[1]}`); }
      return showAccess(mid).then(() => true);
    }
    m = d.match(/^acc:rm:(\d{5,15})$/);
    if (m) {
      await telegram.call("editMessageText", {
        chat_id: Number(ADMIN), message_id: mid, parse_mode: "HTML",
        text: `🗑 <b>Remove</b> <code>${m[1]}</code>?\nAccess ends now and this user's bot stops. Data is kept.`,
        reply_markup: { inline_keyboard: [[{ text: "✅ Remove", callback_data: `acc:rmok:${m[1]}` }, { text: "⬅️ Back", callback_data: "acc:back" }]] },
      });
      return true;
    }
    m = d.match(/^acc:rmok:(\d{5,15})$/);
    if (m) {
      if (access.remove(m[1])) { dropKey(m[1]); queues.drop(m[1]); filePaths.delete(m[1]); log(`removed ${m[1]}`); }
      return showAccess(mid).then(() => true);
    }
    return true; // any other acc:* from admin: consumed, ignored
  }
  const text = update.message?.text?.trim() || "";
  if (/^\/access(@\w+)?$/i.test(text)) return showAccess(null).then(() => true);
  if (pending.addUntil > Date.now() && text && !text.startsWith("/")) {
    pending.addUntil = 0;
    telegram.call("deleteMessage", { chat_id: Number(ADMIN), message_id: update.message.message_id }).catch(() => null);
    const [id, ...rest] = text.split(/\s+/);
    try {
      // key first: the worker unit loads it as soon as access.json changes
      if (isTelegramId(id) && id !== ADMIN) ensureKey(id);
      const added = access.add(id, rest.join(" "));
      if (added) log(`added ${id}`);
      await say(added ? `✅ <b>Access granted</b> · <code>${id}</code>\nThey can open the bot in DM now.` : `ℹ️ <code>${esc(id)}</code> already has access.`);
    } catch (e) {
      await say(`❌ ${esc(e.message)}`);
    }
    if (pending.msgId) telegram.call("deleteMessage", { chat_id: Number(ADMIN), message_id: pending.msgId }).catch(() => null);
    await showAccess(null);
    return true;
  }
  return false;
}

// ─── inbound loop ───
let offset = 0;
async function poll() {
  for (;;) {
    try {
      const res = await fetch(`${API}/getUpdates?offset=${offset}&timeout=30&allowed_updates=${encodeURIComponent('["message","callback_query"]')}`, { signal: AbortSignal.timeout(40_000) });
      const j = await res.json();
      if (!j.ok) { await new Promise((r) => setTimeout(r, 5000)); continue; }
      for (const u of j.result) {
        offset = u.update_id + 1;
        const owner = inboundOwner(u);
        if (!owner || !access.allowed(owner)) continue; // silent: no reply, no answer
        if (!limit(owner)) continue;
        markSeen(owner);
        if (access.isAdmin(owner) && (await adminUpdate(u).catch((e) => { log(`admin: ${e.message}`); return true; }))) continue;
        // Access menu belongs to the admin only: non-admins never reach it, not even their worker.
        if (u.callback_query && (u.callback_query.data === "acc" || u.callback_query.data.startsWith("acc:"))) continue;
        if (/^\/access(@\w+)?(\s|$)/i.test(u.message?.text?.trim() || "")) continue;
        queues.push(owner, u, { callbackId: u.callback_query?.id, fileIds: fileIdsOf(u) });
      }
    } catch (e) {
      if (!/abort/i.test(String(e?.message))) log(`poll: ${String(e?.message || e).slice(0, 100)}`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

const me = await telegram.call("getMe", {});
if (!me?.ok) { console.error("gateway: getMe failed"); process.exit(1); }
await startWorkerApi({
  socketPath: SOCKET,
  ids: () => access.allIds(),
  keyOf,
  allowed: (id) => access.allowed(id),
  queues,
  telegram,
  botInfo: me.result,
  ownsFilePath: (id, fp) => filePaths.get(id)?.has(fp) === true,
  rememberFilePath: (id, fp) => { if (!filePaths.has(id)) filePaths.set(id, new Set()); filePaths.get(id).add(fp); },
  log,
});
log(`online @${me.result.username} · users ${access.users().length}`);
poll();
