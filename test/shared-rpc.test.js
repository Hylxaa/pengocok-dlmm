import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { adminRpcs, sharedRpcEnv, parseEnv } from "../gateway/shared-rpc.js";
import { createAccessStore } from "../gateway/access.js";

test("shared RPC: admin Solana + EVM pools become env lines, removed / bad URLs left out", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "srpc-"));
  fs.mkdirSync(path.join(d, "evm-data"));
  fs.writeFileSync(path.join(d, "rpcs.json"), JSON.stringify({ rpcs: [{ id: "1", url: "https://sol.a/?api-key=k1" }, { id: "2", url: "javascript:x" }] }));
  fs.writeFileSync(path.join(d, "evm-data", "rpcs.json"), JSON.stringify({ rpcs: [{ id: "x", chainId: 8453, url: "https://base.b/v2/k" }], removed: [] }));
  const r = adminRpcs(d, "RPC_URL=https://sol.env\nRPC_4663=https://rh.a/v2/k\nRPC_4663_2=https://rh.b\nTELEGRAM_BOT_TOKEN=nope\n");
  assert.deepEqual(r.sol, ["https://sol.a/?api-key=k1", "https://sol.env"]);
  assert.deepEqual(r.evm[4663], ["https://rh.a/v2/k", "https://rh.b"]);
  assert.deepEqual(r.evm[8453], ["https://base.b/v2/k"]);
  const env = parseEnv(sharedRpcEnv(r));
  assert.equal(env.PULSE_SHARED_RPC, "1");
  assert.equal(env.RPC_URLS, "https://sol.a/?api-key=k1,https://sol.env");
  assert.equal(env.RPC_4663_2, "https://rh.b");
  assert.equal(env.TELEGRAM_BOT_TOKEN, undefined, "only RPC lines, never other admin env");
  assert.equal(env.WALLET_PRIVATE_KEY, undefined);
});

test("access: shared RPC tick per user", () => {
  const acc = createAccessStore(fs.mkdtempSync(path.join(os.tmpdir(), "acc-")), "5550001111");
  acc.add("123456789");
  assert.equal(acc.setSharedRpc("123456789", true), true);
  assert.equal(acc.users()[0].sharedRpc, true);
  assert.equal(acc.setSharedRpc("123456789", false), false);
  assert.equal(acc.setSharedRpc("999999999", true), null);
});
