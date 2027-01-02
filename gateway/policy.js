// Pulse LP gateway policy: pure functions, no I/O. Decides which Telegram updates reach which
// user's worker, and which Bot API calls a worker may make. Everything not explicitly allowed
// is dropped / refused (fail closed).

/** Commands any worker understands (Solana + EVM side). Anything else is dropped silently. */
export const KNOWN_COMMANDS = new Set([
  "start", "menu", "balance", "cancel", "deploy", "history", "positions", "rpc", "settings", "wallet",
  "help", "chain", "wrap", "unwrap", "add", "list", "tokens", "pnl", "generate", "tp", "close",
  "screener", "alerts", "swap", "revoke", "bridge", "evm", "access",
]);

export const MAX_TEXT = 1024;
const ID_RE = /^[1-9][0-9]{4,14}$/;
export const CALLBACK_RE = /^[A-Za-z0-9_:.\-|+=/]{1,64}$/;

export const isTelegramId = (v) => ID_RE.test(String(v ?? ""));

/**
 * Owner of an inbound update, or null to drop it silently.
 * Only private DMs from real users: chat.id must equal from.id, no bots, no groups/channels,
 * no edited / inline / member updates. Text and callback data are size / shape checked.
 */
export function inboundOwner(update) {
  if (!update || typeof update !== "object") return null;
  const cq = update.callback_query;
  if (cq) {
    const from = cq.from;
    const chat = cq.message?.chat;
    if (!from || from.is_bot || !chat || chat.type !== "private") return null;
    if (String(chat.id) !== String(from.id)) return null;
    if (typeof cq.data !== "string" || !CALLBACK_RE.test(cq.data)) return null;
    return isTelegramId(from.id) ? String(from.id) : null;
  }
  const m = update.message;
  if (!m) return null; // edited_message, channel_post, my_chat_member, inline_query, ...
  const from = m.from;
  if (!from || from.is_bot || m.chat?.type !== "private" || String(m.chat.id) !== String(from.id)) return null;
  if (m.forward_origin || m.forward_from || m.via_bot) return null;
  if (typeof m.text === "string") {
    if (m.text.length === 0 || m.text.length > MAX_TEXT) return null;
    const t = m.text.trim();
    if (t.startsWith("/")) {
      const cmd = t.slice(1).split(/[\s@]/)[0].toLowerCase();
      if (!KNOWN_COMMANDS.has(cmd)) return null;
    }
  } else if (m.photo?.length) {
    if (m.caption && m.caption.length > MAX_TEXT) return null;
  } else if (m.document) {
    if (!/^image\//.test(m.document.mime_type || "")) return null;
  } else {
    return null; // stickers, voice, contacts, locations, ...
  }
  return isTelegramId(from.id) ? String(from.id) : null;
}

/** Sliding-window limiter: at most `max` updates per `windowMs` per user. */
export function createRateLimiter({ max = 30, windowMs = 10_000 } = {}) {
  const hits = new Map();
  return (userId, now = Date.now()) => {
    const arr = (hits.get(userId) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) { hits.set(userId, arr); return false; }
    arr.push(now);
    hits.set(userId, arr);
    return true;
  };
}

/** Bot API methods a worker may call. Values: "chat" = bound to the owner's chat. */
const METHODS = {
  getMe: "free",
  sendMessage: "chat",
  editMessageText: "chat",
  editMessageReplyMarkup: "chat",
  editMessageCaption: "chat",
  deleteMessage: "chat",
  sendPhoto: "chat",
  sendChatAction: "chat",
  sendRichMessage: "chat",
  answerCallbackQuery: "callback",
  getFile: "file",
  setMyCommands: "noop",
  deleteWebhook: "noop",
};

export const isAllowedMethod = (m) => Object.hasOwn(METHODS, m);

/**
 * Check (and pin) one outbound Bot API call from `userId`'s worker.
 * Returns { ok: true, params } with chat_id forced to the owner, { ok: true, noop: true } for
 * calls the gateway answers itself, or { ok: false } to refuse.
 * ctx.ownsCallback(id) / ctx.ownsFile(id): ids the gateway delivered to this user.
 */
export function authorizeOutbound(method, params, userId, ctx) {
  const kind = METHODS[method];
  if (!kind) return { ok: false, reason: "method" };
  const p = { ...(params || {}) };
  if (kind === "noop") return { ok: true, noop: true };
  if (kind === "free") return { ok: true, params: p };
  if (kind === "callback") {
    if (!p.callback_query_id || !ctx.ownsCallback(String(p.callback_query_id))) return { ok: false, reason: "callback" };
    delete p.url; // never let a worker open a game / URL through a callback answer
    return { ok: true, params: p };
  }
  if (kind === "file") {
    if (!p.file_id || !ctx.ownsFile(String(p.file_id))) return { ok: false, reason: "file" };
    return { ok: true, params: p };
  }
  // chat-bound
  if (p.chat_id != null && String(p.chat_id) !== String(userId)) return { ok: false, reason: "chat" };
  for (const k of ["inline_message_id", "business_connection_id", "message_thread_id"]) if (k in p) return { ok: false, reason: k };
  if (method === "sendPhoto" && typeof p.photo === "string") {
    // multipart upload (grammY InputFile): photo = "attach://<field>" and that field is a file in this request
    const att = p.photo.match(/^attach:\/\/([A-Za-z0-9_-]{1,64})$/);
    const okAttach = att && ctx.attachments?.has(att[1]);
    if (!okAttach && !ctx.ownsFile(p.photo)) return { ok: false, reason: "photo" };
  }
  p.chat_id = Number(userId);
  return { ok: true, params: p };
}

/** Telegram file ids inside an update delivered to a user (so the worker may fetch them). */
export function fileIdsOf(update) {
  const m = update?.message;
  if (!m) return [];
  const ids = (m.photo || []).map((x) => x.file_id);
  if (m.document?.file_id) ids.push(m.document.file_id);
  return ids.filter(Boolean);
}

/** Online window for the 👥 Access indicator: used the bot within the last 10 minutes. */
export const ACTIVE_MS = 10 * 60_000;

/** Pure: 🟢 active / ⚫ idle + a short "last active" label. */
export function presence(lastSeenMs, now = Date.now(), windowMs = ACTIVE_MS) {
  if (!Number.isFinite(lastSeenMs) || lastSeenMs <= 0) return { dot: "⚫", label: "never used" };
  const ago = Math.max(0, now - lastSeenMs);
  if (ago < windowMs) return { dot: "🟢", label: "active now" };
  const m = Math.floor(ago / 60_000), h = Math.floor(m / 60), d = Math.floor(h / 24);
  return { dot: "⚫", label: `last active ${d ? `${d}d` : h ? `${h}h` : `${m}m`} ago` };
}
