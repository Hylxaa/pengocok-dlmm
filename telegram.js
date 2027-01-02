// Telegram layer — diangkat dari repo agent: long polling, inline keyboard,
// callback query, edit message, auth ketat per chat id. Notifikasi agent dibuang.
import { log } from "./logger.js";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || null;
// Multi-user: a worker talks to the Pulse gateway over a Unix socket instead of Telegram.
// The gateway holds the real token; TELEGRAM_BOT_TOKEN here is the worker's own key.
const API_SOCKET = process.env.TELEGRAM_API_SOCKET || null;
const API_ROOT = API_SOCKET ? "http://pulse-gw" : "https://api.telegram.org";
const BASE  = TOKEN ? `${API_ROOT}/bot${TOKEN}` : null;
let _dispatcher = null;
async function tgDispatcher() {
  if (!API_SOCKET) return undefined;
  if (!_dispatcher) {
    const { Agent } = await import("undici");
    _dispatcher = new Agent({ connect: { socketPath: API_SOCKET } });
  }
  return _dispatcher;
}
/** fetch() to the Bot API: straight to Telegram, or through the gateway socket. */
async function tgFetch(url, opts = {}) {
  const dispatcher = await tgDispatcher();
  return fetch(url, dispatcher ? { ...opts, dispatcher } : opts);
}
const ALLOWED_USER_IDS = new Set(
  String(process.env.TELEGRAM_ALLOWED_USER_IDS || "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
);

const chatId = process.env.TELEGRAM_CHAT_ID || null;
let _offset  = 0;
let _polling = false;
let _warnedMissingChatId = false;
let _warnedMissingAllowedUsers = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isAuthorizedIncomingMessage(msg) {
  const incomingChatId = String(msg.chat?.id || "");
  const senderUserId = msg.from?.id != null ? String(msg.from.id) : null;
  const chatType = msg.chat?.type || "unknown";

  if (!chatId) {
    if (!_warnedMissingChatId) {
      log("telegram_warn", "Ignoring inbound Telegram messages because TELEGRAM_CHAT_ID is not configured. Auto-registration is disabled for safety.");
      _warnedMissingChatId = true;
    }
    return false;
  }

  if (incomingChatId !== chatId) return false;

  if (chatType !== "private" && ALLOWED_USER_IDS.size === 0) {
    if (!_warnedMissingAllowedUsers) {
      log("telegram_warn", "Ignoring group Telegram messages because TELEGRAM_ALLOWED_USER_IDS is not configured. Set explicit allowed user IDs for command/control.");
      _warnedMissingAllowedUsers = true;
    }
    return false;
  }

  if (ALLOWED_USER_IDS.size > 0) {
    if (!senderUserId || !ALLOWED_USER_IDS.has(senderUserId)) return false;
  }

  return true;
}

// ─── Core send ───────────────────────────────────────────────────
export function isEnabled() {
  return !!TOKEN;
}

/* Kirim dgn retry 2x (backoff 2s/5s) — kedipan jaringan bikin pesan hilang permanen.
   Retry HANYA network error / 5xx / 429; 4xx lain = permanen, jangan diulang. */
async function fetchTgRetry(url, opts, tag) {
  const delays = [2000, 5000];
  for (let att = 0; ; att++) {
    try {
      const res = await tgFetch(url, opts);
      if (res.ok || (res.status < 500 && res.status !== 429) || att >= delays.length) return res;
      log("telegram_warn", `${tag} HTTP ${res.status} — retry ${att + 1}/${delays.length}`);
    } catch (e) {
      if (att >= delays.length) throw e;
      log("telegram_warn", `${tag} ${e.message} — retry ${att + 1}/${delays.length}`);
    }
    await sleep(delays[att]);
  }
}

async function postTelegram(method, body) {
  if (!TOKEN || !chatId) return null;
  try {
    const res = await fetchTgRetry(`${BASE}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, ...body }),
    }, method);
    if (!res.ok) {
      const err = await res.text();
      log("telegram_error", `${method} ${res.status}: ${err.slice(0, 200)}`);
      return null;
    }
    return await res.json();
  } catch (e) {
    log("telegram_error", `${method} failed: ${e.message}`);
    return null;
  }
}

async function postTelegramRaw(method, body) {
  if (!TOKEN) return null;
  try {
    const res = await fetchTgRetry(`${BASE}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }, method);
    if (!res.ok) {
      const err = await res.text();
      log("telegram_error", `${method} ${res.status}: ${err.slice(0, 200)}`);
      return null;
    }
    return await res.json();
  } catch (e) {
    log("telegram_error", `${method} failed: ${e.message}`);
    return null;
  }
}

export async function sendMessage(text) {
  if (!TOKEN || !chatId) return;
  return postTelegram("sendMessage", { text: String(text).slice(0, 4096) });
}

export async function sendMessageWithButtons(text, inlineKeyboard) {
  if (!TOKEN || !chatId) return;
  return postTelegram("sendMessage", {
    text: String(text).slice(0, 4096),
    reply_markup: { inline_keyboard: inlineKeyboard },
  });
}

// Track last-edited content to skip Telegram "message is not modified" 400 errors
const _lastEdits = new Map();

export async function editMessage(text, messageId) {
  if (!TOKEN || !chatId || !messageId) return null;
  const t = String(text).slice(0, 4096);
  const key = `${messageId}`;
  if (_lastEdits.get(key) === t) return null;  // skip — content unchanged
  _lastEdits.set(key, t);
  return postTelegram("editMessageText", {
    message_id: messageId,
    text: t,
  });
}

export async function editMessageWithButtons(text, messageId, inlineKeyboard) {
  if (!TOKEN || !chatId || !messageId) return null;
  const t = String(text).slice(0, 4096);
  const key = `${messageId}_btn`;
  if (_lastEdits.get(key) === t) return null;  // skip — content unchanged
  _lastEdits.set(key, t);
  return postTelegram("editMessageText", {
    message_id: messageId,
    text: t,
    reply_markup: { inline_keyboard: inlineKeyboard },
  });
}

export async function sendPhoto(pngBuffer, caption = "") {
  if (!TOKEN || !chatId || !pngBuffer) return null;
  try {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    if (caption) form.append("caption", String(caption).slice(0, 1024));
    form.append("photo", new Blob([pngBuffer], { type: "image/png" }), "pnl-card.png");
    const res = await fetchTgRetry(`${BASE}/sendPhoto`, { method: "POST", body: form }, "sendPhoto");
    if (!res.ok) {
      const err = await res.text();
      log("telegram_error", `sendPhoto ${res.status}: ${err.slice(0, 200)}`);
      return null;
    }
    return await res.json();
  } catch (e) {
    log("telegram_error", `sendPhoto failed: ${e.message}`);
    return null;
  }
}

// Photo + HTML caption + buttons in ONE message (exit card with the exit result under it).
export async function sendPhotoHtml(pngBuffer, html, inlineKeyboard = [], filename = "pnl-card.png") {
  if (!TOKEN || !chatId || !pngBuffer) return null;
  try {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    form.append("caption", String(html).slice(0, 1024));
    form.append("parse_mode", "HTML");
    if (inlineKeyboard.length) form.append("reply_markup", JSON.stringify({ inline_keyboard: inlineKeyboard }));
    form.append("photo", new Blob([pngBuffer], { type: "image/png" }), filename);
    const res = await fetchTgRetry(`${BASE}/sendPhoto`, { method: "POST", body: form }, "sendPhoto");
    if (!res.ok) {
      log("telegram_error", `sendPhoto ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return null;
    }
    return await res.json();
  } catch (e) {
    log("telegram_error", `sendPhoto failed: ${e.message}`);
    return null;
  }
}

// Photo with an inline keyboard (pool picker card).
export async function sendPhotoWithButtons(pngBuffer, caption, inlineKeyboard, filename = "card.png") {
  if (!TOKEN || !chatId || !pngBuffer) return null;
  try {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    if (caption) form.append("caption", String(caption).slice(0, 1024));
    form.append("reply_markup", JSON.stringify({ inline_keyboard: inlineKeyboard }));
    form.append("photo", new Blob([pngBuffer], { type: "image/png" }), filename);
    const res = await fetchTgRetry(`${BASE}/sendPhoto`, { method: "POST", body: form }, "sendPhoto");
    if (!res.ok) {
      log("telegram_error", `sendPhoto ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return null;
    }
    return await res.json();
  } catch (e) {
    log("telegram_error", `sendPhoto failed: ${e.message}`);
    return null;
  }
}
// Persistent keyboard under the chat input (Telegram reply keyboard).
export const HOME_LABEL = "🏠 Home";
export const POSITIONS_LABEL = "📊 Positions";
export const SETTINGS_LABEL = "⚙️ Settings";
export const REPLY_KEYBOARD = {
  keyboard: [[{ text: HOME_LABEL }, { text: POSITIONS_LABEL }], [{ text: SETTINGS_LABEL }]],
  resize_keyboard: true,
  is_persistent: true,
};

export async function sendHtmlWithReplyKeyboard(html, keyboard = REPLY_KEYBOARD) {
  if (!TOKEN || !chatId) return;
  return postTelegram("sendMessage", { text: String(html).slice(0, 4096), parse_mode: "HTML", reply_markup: keyboard });
}

export async function sendHtmlWithButtons(html, inlineKeyboard) {
  if (!TOKEN || !chatId) return;
  return postTelegram("sendMessage", {
    text: String(html).slice(0, 4096), parse_mode: "HTML", link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: inlineKeyboard },
  });
}

export async function editHtmlWithButtons(html, messageId, inlineKeyboard) {
  if (!TOKEN || !chatId || !messageId) return null;
  _lastEdits.delete(`${messageId}_btn`);
  return postTelegram("editMessageText", {
    message_id: messageId, text: String(html).slice(0, 4096), parse_mode: "HTML", link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: inlineKeyboard },
  });
}

export async function deleteMessage(messageId) {
  if (!TOKEN || !chatId || !messageId) return null;
  return postTelegram("deleteMessage", { message_id: messageId });
}

export async function answerCallbackQuery(callbackQueryId, text = "") {
  if (!TOKEN || !callbackQueryId) return null;
  return postTelegramRaw("answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    ...(text ? { text: String(text).slice(0, 200) } : {}),
  });
}

// ─── Long polling ────────────────────────────────────────────────
// Every update is handled in arrival order on one lane, like before (a reply typed after a
// prompt always runs after the tap that opened the prompt). The difference: actions that send
// transactions (deploy, exit, claim, reposition, withdraw & add) start in order but then run on
// their own, so a 30-60 s exit no longer freezes every other button. A second tap on the same
// action message waits for the first.
const SLOW_ACTION = /^(dep:go|pos:xg|pos:xsg|pos:cg|pos:cs|pos:rpg|flip:g|tok:go)(:|$)/;
let mainLane = Promise.resolve();
const actionLanes = new Map();

export const isSlowAction = (data) => SLOW_ACTION.test(String(data || ""));
/** Transaction actions still running (🔄 Restart waits for 0). */
export const busyActions = () => actionLanes.size;

/** Confirm every update read so far, so a restart does not replay them (e.g. the restart tap). */
export async function ackUpdates() {
  if (!TOKEN) return;
  await tgFetch(`${BASE}/getUpdates?offset=${_offset}&timeout=0`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
}

export function laneKey(update) {
  const m = update.callback_query?.message;
  return m ? `msg:${m.message_id}` : "text";
}

const swallow = (e) => log("telegram_error", `handler: ${e?.message || e}`);

/** Queue one update. Returns a promise that settles when its handler finished. */
export function dispatch(update, job) {
  if (!isSlowAction(update.callback_query?.data)) {
    const run = mainLane.then(job).catch(swallow);
    mainLane = run;
    return run;
  }
  const key = laneKey(update);
  let finished;
  // Start in order (the handler reads the session synchronously), but do not hold the lane.
  mainLane = mainLane.then(() => {
    const prev = actionLanes.get(key) || Promise.resolve();
    finished = prev.then(job).catch(swallow);
    actionLanes.set(key, finished);
    finished.finally(() => { if (actionLanes.get(key) === finished) actionLanes.delete(key); });
  });
  return mainLane.then(() => finished);
}

// Hub (one bot for Solana + EVM): bot.js may claim an authorized update before the Solana
// handlers see it (e.g. forward it to the EVM process). Returns true when claimed.
let _preRoute = null;
export function setPreRoute(fn) { _preRoute = fn; }

function preRouted(update) {
  if (!_preRoute) return false;
  const cq = update.callback_query;
  const probe = cq?.message ? { chat: cq.message.chat, from: cq.from } : update.message;
  if (!probe || !isAuthorizedIncomingMessage(probe)) return false;
  try { return _preRoute(update) === true; }
  catch (e) { log("telegram_error", `preRoute: ${e?.message || e}`); return false; }
}

async function poll(onMessage) {
  while (_polling) {
    try {
      const res = await tgFetch(
        `${BASE}/getUpdates?offset=${_offset}&timeout=30`,
        { signal: AbortSignal.timeout(35_000) }
      );
      if (!res.ok) { await sleep(5000); continue; }
      const data = await res.json();
      for (const update of data.result || []) {
        _offset = update.update_id + 1;
        if (preRouted(update)) continue;
        const callback = update.callback_query;
        if (callback?.data && callback?.message) {
          const callbackMsg = {
            chat: callback.message.chat,
            from: callback.from,
            text: callback.data,
          };
          if (!isAuthorizedIncomingMessage(callbackMsg)) continue;
          // Toast-style handlers (pos:soon) answer with their own text later.
          const answered = !/^(pos:soon|dep:nop)/.test(callback.data);
          if (answered) answerCallbackQuery(callback.id).catch(() => null);
          dispatch(update, () => onMessage({
            answered,
            ...callbackMsg,
            isCallback: true,
            callbackQueryId: callback.id,
            callbackData: callback.data,
            messageId: callback.message.message_id,
            isPhoto: Boolean(callback.message.photo),
          }));
          continue;
        }
        const msg = update.message;
        // Photos are accepted only while a prompt asks for one (e.g. card background).
        if (msg?.photo?.length && !msg.text) {
          if (!isAuthorizedIncomingMessage(msg)) continue;
          dispatch(update, () => onMessage({ ...msg, text: "", photoFileId: msg.photo.at(-1).file_id }));
          continue;
        }
        if (msg?.document && /^image\//.test(msg.document.mime_type || "") && !msg.text) {
          if (!isAuthorizedIncomingMessage(msg)) continue;
          dispatch(update, () => onMessage({ ...msg, text: "", photoFileId: msg.document.file_id }));
          continue;
        }
        if (!msg?.text) continue;
        if (!isAuthorizedIncomingMessage(msg)) continue;
        dispatch(update, () => onMessage(msg));
      }
    } catch (e) {
      if (!e.message?.includes("aborted")) {
        log("telegram_error", `Poll error: ${e.message}${e.cause?.code ? ` (${e.cause.code})` : ""}`);
      }
      await sleep(5000);
    }
  }
}

export function startPolling(onMessage) {
  if (!TOKEN) return;
  _polling = true;
  poll(onMessage); // fire-and-forget
  log("telegram", "Bot polling started");
}

export function stopPolling() {
  _polling = false;
}

/** Download a file sent to the bot (max 10 MB). */
export async function downloadTelegramFile(fileId) {
  if (!BASE) throw new Error("Telegram not configured");
  const meta = await tgFetch(`${BASE}/getFile?file_id=${encodeURIComponent(fileId)}`).then((r) => r.json());
  const fp = meta?.result?.file_path;
  if (!fp) throw new Error("File tidak bisa diambil dari Telegram");
  if (meta.result.file_size > 10 * 1024 * 1024) throw new Error("Gambar maksimal 10 MB");
  const res = await tgFetch(`${API_ROOT}/file/bot${TOKEN}/${fp}`);
  if (!res.ok) throw new Error(`Download gagal: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
