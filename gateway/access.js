// Allow-list of Telegram IDs (admin + users). File: <dir>/access.json, mode 0600.
import fs from "node:fs";
import path from "node:path";
import { isTelegramId } from "./policy.js";

export function createAccessStore(dir, adminId) {
  if (!isTelegramId(adminId)) throw new Error("TELEGRAM_CHAT_ID (admin) must be a numeric Telegram user ID");
  const file = path.join(dir, "access.json");
  const admin = String(adminId);

  const read = () => {
    try {
      const j = JSON.parse(fs.readFileSync(file, "utf8"));
      return { users: Array.isArray(j.users) ? j.users.filter((u) => isTelegramId(u?.id) && u.id !== admin) : [] };
    } catch {
      return { users: [] };
    }
  };
  const write = (data) => {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ admin, users: data.users }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };

  return {
    admin,
    /** Write an empty list on first start so the reconcile unit has a file to read. */
    init() { if (!fs.existsSync(file)) write({ users: [] }); },
    isAdmin: (id) => String(id) === admin,
    allowed: (id) => String(id) === admin || read().users.some((u) => u.id === String(id)),
    users: () => read().users,
    /** All IDs that get a worker (admin first). */
    allIds: () => [admin, ...read().users.map((u) => u.id)],
    add(id, label = "") {
      const sid = String(id).trim();
      if (!isTelegramId(sid)) throw new Error("ID must be a numeric Telegram user ID");
      if (sid === admin) throw new Error("That is the admin ID");
      const data = read();
      if (data.users.some((u) => u.id === sid)) return false;
      if (data.users.length >= 9) throw new Error("Max 10 users (admin + 9)");
      data.users.push({ id: sid, label: String(label).replace(/[^\p{L}\p{N} _.-]/gu, "").slice(0, 24), addedAt: new Date().toISOString() });
      write(data);
      return true;
    },
    /** Tick / untick "use the admin RPCs" for one user. Returns the new state or null. */
    setSharedRpc(id, on) {
      const data = read();
      const u = data.users.find((x) => x.id === String(id));
      if (!u) return null;
      u.sharedRpc = Boolean(on);
      write(data);
      return u.sharedRpc;
    },
    remove(id) {
      const data = read();
      const before = data.users.length;
      data.users = data.users.filter((u) => u.id !== String(id));
      write(data);
      return data.users.length !== before;
    },
  };
}
