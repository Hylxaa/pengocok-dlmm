import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.STORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "setpresets-"));
process.env.TELEGRAM_BOT_TOKEN = "123:test";
process.env.TELEGRAM_CHAT_ID = "42";

const calls = [];
let nextId = 100;
globalThis.fetch = async (url, init) => {
  const method = String(url).split("/").pop();
  const body = JSON.parse(init?.body || "{}");
  calls.push({ method, body });
  return new Response(JSON.stringify({ ok: true, result: { message_id: nextId++ } }), { status: 200, headers: { "content-type": "application/json" } });
};

const { editAmounts, editRanges } = await import("../bot/settings.js");
const { getSession } = await import("../bot/session.js");
const { loadSettings } = await import("../store.js");

test("Settings amount preset: a valid reply saves and confirms with a fresh Settings screen", async () => {
  calls.length = 0;
  await editAmounts({ messageId: 7 });
  const prompt = calls.find((c) => c.method === "sendMessage");
  assert.match(prompt.body.text, /preset amount/);
  const handler = getSession().awaitingText;
  getSession().awaitingText = null;
  calls.length = 0;
  await handler("0,5 1 3", { message_id: 55 });
  assert.deepEqual(loadSettings().amountPresets, [0.5, 1, 3]);
  const deleted = calls.filter((c) => c.method === "deleteMessage").map((c) => c.body.message_id);
  assert.deepEqual(deleted.sort(), [100, 55, 7].sort(), "typed reply, prompt and old Settings screen removed");
  const shown = calls.find((c) => c.method === "sendMessage");
  assert.match(shown.body.text, /✅ Amount presets disimpan: 0\.5, 1, 3 SOL/);
  assert.match(shown.body.text, /⚙️ Settings/);
  assert.ok(shown.body.reply_markup.inline_keyboard.length > 0, "Settings buttons are back");
});

test("Settings range preset: an invalid reply says so and keeps waiting", async () => {
  calls.length = 0;
  await editRanges({ messageId: 8 });
  const handler = getSession().awaitingText;
  getSession().awaitingText = null;
  calls.length = 0;
  await handler("abc", { message_id: 56 });
  assert.ok(calls.some((c) => c.method === "sendMessage" && /Format salah/.test(c.body.text)), "invalid input is answered");
  assert.equal(typeof getSession().awaitingText, "function", "prompt still open");
  const again = getSession().awaitingText;
  getSession().awaitingText = null;
  calls.length = 0;
  await again("-30% -50%+5", { message_id: 57 });
  assert.deepEqual(loadSettings().rangePresets, [{ down: 30, up: 0 }, { down: 50, up: 5 }]);
  assert.ok(calls.some((c) => c.method === "sendMessage" && /✅ Range presets disimpan: -30%, -50% \+5%/.test(c.body.text)));
});
