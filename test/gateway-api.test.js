import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createQueues } from "../gateway/queues.js";
import { startWorkerApi } from "../gateway/worker-api.js";
import { createAccessStore } from "../gateway/access.js";

const A = "1111111111", B = "2222222222";
const KEY = { [A]: "a".repeat(43), [B]: "b".repeat(43) };

function call(sock, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : "";
    const req = http.request({ socketPath: sock, path: urlPath, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } }, (res) => {
      let s = "";
      res.on("data", (c) => (s += c));
      res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(s || "{}") }));
    });
    req.on("error", reject);
    req.end(data);
  });
}

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-"));
  const sock = path.join(dir, "gw.sock");
  const queues = createQueues();
  const sent = [];
  const telegram = { call: async (method, params) => { sent.push({ method, params }); return { ok: true, result: { message_id: 7 } }; }, file: async () => new Response("x") };
  const allowed = new Set([A, B]);
  const server = await startWorkerApi({
    socketPath: sock, ids: () => [A, B], keyOf: (id) => KEY[id], allowed: (id) => allowed.has(id), queues, telegram,
    botInfo: { id: 1, is_bot: true, username: "t" }, ownsFilePath: () => false, rememberFilePath: () => {}, log: () => {},
  });
  return { dir, sock, queues, sent, server, allowed };
}

test("a worker only receives its own owner's updates", async () => {
  const t = await setup();
  t.queues.push(A, { message: { text: "for A" } });
  t.queues.push(B, { message: { text: "for B" } });
  const ra = await call(t.sock, `/bot${KEY[A]}/getUpdates`, { offset: 0, timeout: 0 });
  const rb = await call(t.sock, `/bot${KEY[B]}/getUpdates`, { offset: 0, timeout: 0 });
  assert.deepEqual(ra.json.result.map((u) => u.message.text), ["for A"]);
  assert.deepEqual(rb.json.result.map((u) => u.message.text), ["for B"]);
  t.server.close();
});

test("a worker cannot message another user, use a foreign callback, or call unknown methods", async () => {
  const t = await setup();
  t.queues.push(A, { callback_query: { id: "cqA" } }, { callbackId: "cqA" });
  const ok = await call(t.sock, `/bot${KEY[A]}/sendMessage`, { chat_id: Number(A), text: "hi" });
  assert.equal(ok.status, 200);
  assert.equal(t.sent.at(-1).params.chat_id, Number(A));
  const noChat = await call(t.sock, `/bot${KEY[A]}/sendMessage`, { text: "hi" });
  assert.equal(noChat.status, 200);
  assert.equal(t.sent.at(-1).params.chat_id, Number(A), "missing chat_id is pinned to the owner");
  const n = t.sent.length;
  assert.equal((await call(t.sock, `/bot${KEY[A]}/sendMessage`, { chat_id: Number(B), text: "hi B" })).status, 403);
  assert.equal((await call(t.sock, `/bot${KEY[B]}/answerCallbackQuery`, { callback_query_id: "cqA" })).status, 403);
  assert.equal((await call(t.sock, `/bot${KEY[A]}/forwardMessage`, { chat_id: Number(B) })).status, 403);
  assert.equal((await call(t.sock, `/bot${KEY[A]}/setWebhook`, { url: "https://evil" })).status, 403);
  assert.equal(t.sent.length, n, "nothing refused reached Telegram");
  t.server.close();
});

test("unknown / wrong keys and removed users get 404, nothing reaches Telegram", async () => {
  const t = await setup();
  assert.equal((await call(t.sock, `/bot${"z".repeat(43)}/getUpdates`, {})).status, 404);
  assert.equal((await call(t.sock, `/bot/getMe`, {})).status, 404);
  assert.equal((await call(t.sock, `/../../etc/passwd`, {})).status, 404);
  t.allowed.delete(B);
  assert.equal((await call(t.sock, `/bot${KEY[B]}/sendMessage`, { text: "x" })).status, 404);
  assert.equal(t.sent.length, 0);
  t.server.close();
});

test("access store: admin fixed, numeric ids only, max 9 users, remove keeps nothing in the list", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-"));
  const acc = createAccessStore(dir, "5550001111");
  assert.throws(() => acc.add("abc"), /numeric/);
  assert.throws(() => acc.add("5550001111"), /admin/);
  assert.equal(acc.add("123456789", "jhon<script>"), true);
  assert.equal(acc.users()[0].label, "jhonscript");
  assert.equal(acc.add("123456789"), false);
  assert.equal(acc.allowed("123456789"), true);
  assert.equal(acc.allowed("999999999"), false);
  for (let i = 0; i < 8; i++) acc.add(String(200000000 + i));
  assert.throws(() => acc.add("300000000"), /Max 10 users/);
  assert.equal(acc.remove("123456789"), true);
  assert.equal(acc.allowed("123456789"), false);
  assert.equal((fs.statSync(path.join(dir, "access.json")).mode & 0o777).toString(8), "600");
});

test("queues: update_id keeps rising after a gateway restart (worker offset from before still works)", async () => {
  const before = createQueues();
  before.push(A, { message: { text: "old" } }, {}, 1_000);
  const oldOffset = (await before.take(A, 0, 0)).at(-1).update_id + 1;
  const after = createQueues(); // restart: fresh memory
  after.push(A, { message: { text: "new" } }, {}, 2_000);
  assert.deepEqual((await after.take(A, oldOffset, 0)).map((u) => u.message.text), ["new"]);
});
