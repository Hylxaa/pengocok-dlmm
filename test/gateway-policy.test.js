import test from "node:test";
import assert from "node:assert/strict";
import { inboundOwner, authorizeOutbound, createRateLimiter, isTelegramId, fileIdsOf } from "../gateway/policy.js";

const A = 1111111111, B = 2222222222;
const dm = (id, extra = {}) => ({ message: { message_id: 1, from: { id, is_bot: false }, chat: { id, type: "private" }, ...extra } });
const cb = (id, data, chatId = id, type = "private") => ({ callback_query: { id: "cq1", from: { id, is_bot: false }, data, message: { message_id: 9, chat: { id: chatId, type } } } });

test("inbound: only private DMs from real users reach a worker", () => {
  assert.equal(inboundOwner(dm(A, { text: "/start" })), String(A));
  assert.equal(inboundOwner(dm(A, { text: "7" })), String(A));
  assert.equal(inboundOwner(cb(A, "pos:v:abc")), String(A));
  // groups / channels / spoofed chat / bots: dropped
  assert.equal(inboundOwner({ message: { from: { id: A }, chat: { id: -100, type: "group" }, text: "/start" } }), null);
  assert.equal(inboundOwner({ message: { from: { id: A }, chat: { id: B, type: "private" }, text: "hi" } }), null);
  assert.equal(inboundOwner({ message: { from: { id: A, is_bot: true }, chat: { id: A, type: "private" }, text: "hi" } }), null);
  assert.equal(inboundOwner(cb(A, "pos:v:x", B)), null);
  assert.equal(inboundOwner(cb(A, "pos:v:x", A, "group")), null);
  // other update kinds
  assert.equal(inboundOwner({ edited_message: dm(A, { text: "x" }).message }), null);
  assert.equal(inboundOwner({ my_chat_member: {} }), null);
  assert.equal(inboundOwner({ inline_query: { from: { id: A } } }), null);
  assert.equal(inboundOwner(null), null);
});

test("inbound: unknown commands, oversized text, odd content and forwards are dropped", () => {
  assert.equal(inboundOwner(dm(A, { text: "/eval process.exit()" })), null);
  assert.equal(inboundOwner(dm(A, { text: "/shell" })), null);
  assert.equal(inboundOwner(dm(A, { text: "/START@Cimenglex_bot" })), String(A));
  assert.equal(inboundOwner(dm(A, { text: "x".repeat(1025) })), null);
  assert.equal(inboundOwner(dm(A, { sticker: {} })), null);
  assert.equal(inboundOwner(dm(A, { voice: {} })), null);
  assert.equal(inboundOwner(dm(A, { document: { mime_type: "application/x-sh", file_id: "f" } })), null);
  assert.equal(inboundOwner(dm(A, { document: { mime_type: "image/png", file_id: "f" } })), String(A));
  assert.equal(inboundOwner(dm(A, { text: "hi", forward_origin: { type: "user" } })), null);
  assert.equal(inboundOwner(cb(A, "x".repeat(65))), null);
  assert.equal(inboundOwner(cb(A, "pos;rm -rf")), null);
});

test("rate limiter drops bursts per user", () => {
  const ok = createRateLimiter({ max: 3, windowMs: 1000 });
  assert.deepEqual([ok("a", 0), ok("a", 1), ok("a", 2), ok("a", 3), ok("b", 3)], [true, true, true, false, true]);
  assert.equal(ok("a", 1500), true);
});

test("outbound: chat_id is pinned to the owner, another user's chat is refused", () => {
  const ctx = { ownsCallback: () => false, ownsFile: () => false };
  assert.deepEqual(authorizeOutbound("sendMessage", { text: "hi" }, String(A), ctx), { ok: true, params: { text: "hi", chat_id: A } });
  assert.equal(authorizeOutbound("sendMessage", { chat_id: B, text: "hi" }, String(A), ctx).ok, false);
  assert.equal(authorizeOutbound("editMessageText", { chat_id: String(A), message_id: 3, text: "x" }, String(A), ctx).params.chat_id, A);
  assert.equal(authorizeOutbound("sendMessage", { inline_message_id: "z" }, String(A), ctx).ok, false);
});

test("outbound: callbacks / files only when delivered to this user; unknown methods refused", () => {
  const ctx = { ownsCallback: (id) => id === "cqA", ownsFile: (id) => id === "fA" };
  assert.equal(authorizeOutbound("answerCallbackQuery", { callback_query_id: "cqA", url: "https://evil" }, String(A), ctx).params.url, undefined);
  assert.equal(authorizeOutbound("answerCallbackQuery", { callback_query_id: "cqB" }, String(A), ctx).ok, false);
  assert.equal(authorizeOutbound("getFile", { file_id: "fA" }, String(A), ctx).ok, true);
  assert.equal(authorizeOutbound("getFile", { file_id: "fB" }, String(A), ctx).ok, false);
  assert.equal(authorizeOutbound("sendPhoto", { photo: "https://x/y.png" }, String(A), ctx).ok, false);
  for (const m of ["forwardMessage", "copyMessage", "getChat", "banChatMember", "setWebhook", "getUpdatesX", "logOut", "close"]) {
    assert.equal(authorizeOutbound(m, {}, String(A), ctx).ok, false, m);
  }
  assert.equal(authorizeOutbound("setMyCommands", { commands: [] }, String(A), ctx).noop, true);
});

test("telegram id and file id helpers", () => {
  assert.equal(isTelegramId("5550001111"), true);
  assert.equal(isTelegramId("0123"), false);
  assert.equal(isTelegramId("12a45"), false);
  assert.deepEqual(fileIdsOf(dm(A, { photo: [{ file_id: "s" }, { file_id: "l" }] })), ["s", "l"]);
});

test("sendPhoto: attach:// only for a file uploaded in the same request", async () => {
  const { authorizeOutbound } = await import("../gateway/policy.js");
  const ctx = (names) => ({ ownsCallback: () => false, ownsFile: () => false, attachments: new Set(names) });
  assert.equal(authorizeOutbound("sendPhoto", { photo: "attach://abc" }, "1111111111", ctx(["abc"])).ok, true);
  assert.equal(authorizeOutbound("sendPhoto", { photo: "attach://abc" }, "1111111111", ctx([])).ok, false);
  assert.equal(authorizeOutbound("sendPhoto", { photo: "someone-elses-file-id" }, "1111111111", ctx(["abc"])).ok, false);
});

test("presence: green inside 10 minutes, black with last active label after", async () => {
  const { presence, ACTIVE_MS } = await import("../gateway/policy.js");
  const now = 1_800_000_000_000;
  assert.equal(ACTIVE_MS, 600_000);
  assert.deepEqual(presence(now - 60_000, now), { dot: "🟢", label: "active now" });
  assert.deepEqual(presence(now - 25 * 60_000, now), { dot: "⚫", label: "last active 25m ago" });
  assert.deepEqual(presence(now - 3 * 3600_000, now), { dot: "⚫", label: "last active 3h ago" });
  assert.deepEqual(presence(now - 50 * 3600_000, now), { dot: "⚫", label: "last active 2d ago" });
  assert.deepEqual(presence(undefined, now), { dot: "⚫", label: "never used" });
});
