// Runs as root (pulse-lp-reconcile.service) whenever access.json or the admin RPC lists change:
// - writes / removes /etc/pulse-lp/shared-rpc-<id>.env for users the admin ticked for shared RPC
// - starts a worker for every allowed Telegram ID, stops workers for removed IDs
// - restarts a running worker whose shared RPC file changed
// Accepts only numeric IDs, calls systemctl with argument arrays (no shell), never logs a URL.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { adminRpcs, sharedRpcEnv } from "./shared-rpc.js";

const FILE = "/var/lib/pulse-lp-gw/access.json";
const KEYS = "/var/lib/pulse-lp-gw/keys";
const ETC = "/etc/pulse-lp";
const ID = /^[1-9][0-9]{4,14}$/;
const sc = (...args) => execFileSync("/usr/bin/systemctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

let j;
try { j = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { console.error("reconcile: access.json unreadable"); process.exit(0); }
const admin = ID.test(String(j.admin)) ? String(j.admin) : null;
const users = (Array.isArray(j.users) ? j.users : []).filter((u) => ID.test(String(u?.id)) && String(u.id) !== admin);
const want = new Set([admin, ...users.map((u) => String(u.id))].filter(Boolean));

const running = new Set(
  sc("list-units", "--all", "--plain", "--no-legend", "pulse-lp-user@*.service")
    .split("\n").map((l) => l.trim().split(/\s+/)[0]).filter(Boolean)
    .map((u) => u.match(/^pulse-lp-user@([0-9]+)\.service$/)?.[1]).filter((id) => id && ID.test(id)),
);

// ─── shared RPC files ───
let shared = null;
if (admin && users.some((u) => u.sharedRpc === true)) {
  let envText = "";
  try { envText = fs.readFileSync(`${ETC}/user-${admin}.env`, "utf8"); } catch {}
  shared = sharedRpcEnv(adminRpcs(`/var/lib/private/pulse-lp-users/${admin}`, envText));
}
const changed = new Set();
for (const u of users) {
  const id = String(u.id);
  const f = `${ETC}/shared-rpc-${id}.env`;
  let cur = null;
  try { cur = fs.readFileSync(f, "utf8"); } catch {}
  const next = u.sharedRpc === true ? shared : null;
  if (cur === next) continue;
  if (next == null) fs.rmSync(f, { force: true });
  else { fs.writeFileSync(`${f}.tmp`, next, { mode: 0o600 }); fs.renameSync(`${f}.tmp`, f); }
  changed.add(id);
  console.log(`shared rpc ${next == null ? "off" : "on"} ${id}`);
}
// files of users that are gone
for (const name of fs.readdirSync(ETC)) {
  const m = name.match(/^shared-rpc-([0-9]+)\.env$/);
  if (m && !users.some((u) => String(u.id) === m[1])) fs.rmSync(`${ETC}/${name}`, { force: true });
}

// ─── workers ───
for (const id of want) {
  if (!fs.existsSync(`${KEYS}/${id}.key`)) { console.error(`reconcile: no key for ${id}`); continue; }
  try {
    if (running.has(id) && changed.has(id)) { sc("restart", `pulse-lp-user@${id}.service`); console.log(`restarted ${id}`); }
    else { sc("enable", "--now", `pulse-lp-user@${id}.service`); }
  } catch (e) { console.error(`start ${id}: ${e.message.slice(0, 120)}`); }
}
for (const id of running) {
  if (want.has(id)) continue;
  try { sc("disable", "--now", `pulse-lp-user@${id}.service`); console.log(`stopped ${id}`); } catch (e) { console.error(`stop ${id}: ${e.message.slice(0, 120)}`); }
}
