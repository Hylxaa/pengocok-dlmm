import test from "node:test";
import assert from "node:assert/strict";
import { canRestart, restartScreen } from "../bot/restart.js";
import { routeUpdate } from "../bot/hub.js";

test("restart: button only under systemd", () => {
  assert.equal(canRestart({}), false);
  assert.equal(canRestart({ INVOCATION_ID: "abc" }), true);
});

test("restart: confirm first, blocked while a transaction runs, back goes to the right chain", () => {
  const c = restartScreen({ back: "hub:evm" });
  assert.deepEqual(c.buttons[0].map((b) => b.callback_data), ["hub:rst:go", "hub:evm"]);
  assert.match(c.text, /Positions, wallets and settings stay/);
  const busy = restartScreen({ busy: 1 });
  assert.match(busy.text, /still running/);
  assert.ok(!busy.buttons.flat().some((b) => b.callback_data === "hub:rst:go"), "no restart while busy");
});

test("restart: tap from the EVM menu is handled by the Solana side (hub), never forwarded", () => {
  const u = (data) => ({ update_id: 1, callback_query: { id: "q", data, from: { id: 1 }, message: { message_id: 2, chat: { id: 1 } } } });
  assert.equal(routeUpdate(u("hub:rst"), "evm").to, "solana");
  assert.equal(routeUpdate(u("hub:rst:go"), "evm").to, "solana");
});
