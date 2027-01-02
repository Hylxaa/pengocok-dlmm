import { test } from "node:test";
import assert from "node:assert/strict";
import { routeUpdate } from "../bot/hub.js";
import { HOME_LABEL } from "../telegram.js";

const cb = (data) => ({ update_id: 1, callback_query: { id: "q", data, message: { message_id: 9, chat: { id: 1 } } } });
const txt = (text) => ({ update_id: 1, message: { message_id: 5, chat: { id: 1 }, text } });
const CA = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
const POOLID = "0x5959db1d07b8b7ce416a763bf1a99df2511cc4e2876dc7d4b7d475d22afd1148";
const MINT = "6YyT8uBipqEJihYKFUenSseLC7aaw9hrg65snyswpump";

test("hub: EVM buttons go to EVM, Solana buttons stay", () => {
  assert.equal(routeUpdate(cb("e:set:chain:56"), "solana").to, "evm");
  for (const d of ["pos", "pos:x:1", "set", "wal", "flip:g:1", "dep:go", "menu"]) {
    assert.equal(routeUpdate(cb(d), "evm").to, "solana", d);
  }
});

test("hub: picker buttons", () => {
  assert.deepEqual(routeUpdate(cb("hub:menu"), "evm"), { to: "picker", edit: true });
  const evm = routeUpdate(cb("hub:evm"), "solana");
  assert.equal(evm.to, "evm"); assert.equal(evm.mode, "evm");
  assert.equal(evm.update.callback_query.data, "e:evm:menu");
  assert.deepEqual(routeUpdate(cb("hub:sol"), "evm"), { to: "solana", mode: "solana", menu: true });
});

test("hub: pasting a CA picks the family on its own", () => {
  assert.deepEqual(routeUpdate(txt(CA), "solana").to, "evm");
  assert.equal(routeUpdate(txt(POOLID), "solana").mode, "evm");
  assert.deepEqual(routeUpdate(txt(MINT), "evm"), { to: "solana", mode: "solana" });
  assert.deepEqual(routeUpdate(txt(MINT), "solana"), { to: "solana" });
});

test("hub: text follows the current mode, Home shows the picker", () => {
  assert.equal(routeUpdate(txt("25"), "evm").to, "evm");
  assert.equal(routeUpdate(txt("25"), "solana").to, "solana");
  assert.equal(routeUpdate(txt("📊 Positions"), "evm").to, "evm");
  assert.equal(routeUpdate(txt("📊 Positions"), "solana").to, "solana");
  assert.equal(routeUpdate(txt("🏠 Home"), "evm").update.message.text, "/evm");
  assert.deepEqual(routeUpdate(txt("🏠 Home"), "solana"), { to: "solana", menu: true });
  assert.equal(routeUpdate(txt("/menu"), "evm").update.message.text, "/evm");
});

test("hub: /start shows the picker", () => {
  assert.equal(routeUpdate(txt("/start"), "evm").to, "picker");
});

test("hub: chain toggle next to Home / Positions flips the mode", () => {
  assert.deepEqual(routeUpdate(txt("◎"), "solana"), { to: "toggle", mode: "evm" });
  assert.deepEqual(routeUpdate(txt("⟠"), "evm"), { to: "toggle", mode: "solana" });
});

test("hub: inline switch button and the fixed keyboard label", () => {
  assert.deepEqual(routeUpdate(cb("hub:tog"), "solana"), { to: "toggle", mode: "evm" });
  assert.deepEqual(routeUpdate(cb("hub:tog"), "evm"), { to: "toggle", mode: "solana" });
  assert.deepEqual(routeUpdate(txt("◎ SOL"), "evm"), { to: "toggle", mode: "solana" });
  assert.deepEqual(routeUpdate(txt("⟠ EVM"), "solana"), { to: "toggle", mode: "evm" });
});

test("hub: keyboard toggle shows the chain a tap switches to", async () => {
  const { replyKeyboard } = await import("../bot/hub.js");
  assert.equal(replyKeyboard("evm").keyboard[0][0].text, "◎ SOL");
  assert.equal(replyKeyboard("solana").keyboard[0][0].text, "⟠ EVM");
  assert.deepEqual(replyKeyboard("evm").keyboard[0].slice(1).map((b) => b.text), ["🏠 Home", "📊 Positions"]);
  // ⚙️ Settings alone on the bottom row
  assert.deepEqual(replyKeyboard("solana").keyboard.at(-1).map((b) => b.text), ["⚙️ Settings"]);
});

test("hub: ⚙️ Settings opens the settings of the active chain", () => {
  const e = routeUpdate(txt("⚙️ Settings"), "evm");
  assert.equal(e.to, "evm");
  assert.equal(e.update.message.text, "/settings");
  assert.deepEqual(e.update.message.entities, [{ type: "bot_command", offset: 0, length: 9 }]);
  // Solana: bot.js handles the label itself (opens Solana settings)
  assert.deepEqual(routeUpdate(txt("⚙️ Settings"), "solana"), { to: "solana" });
});

test("hub: 🏠 Home on EVM becomes a real /evm command (bot_command entity)", () => {
  const r = routeUpdate(txt(HOME_LABEL), "evm");
  assert.equal(r.to, "evm");
  assert.equal(r.update.message.text, "/evm");
  assert.deepEqual(r.update.message.entities, [{ type: "bot_command", offset: 0, length: 4 }]);
  const m = routeUpdate(txt("/menu"), "evm");
  assert.deepEqual(m.update.message.entities, [{ type: "bot_command", offset: 0, length: 4 }]);
});
