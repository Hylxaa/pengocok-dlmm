// Pulse LP worker entry (multi-user): one process per Telegram user, started by
// pulse-lp-user@<id>.service. The worker key comes from the systemd credential "gwkey"
// (never the real bot token); Telegram traffic goes through the gateway socket.
import fs from "node:fs";
import path from "node:path";

const id = process.env.TELEGRAM_CHAT_ID || "";
if (!/^[1-9][0-9]{4,14}$/.test(id)) {
  console.error("worker: TELEGRAM_CHAT_ID must be the owner's numeric Telegram ID");
  process.exit(1);
}
const credDir = process.env.CREDENTIALS_DIRECTORY;
if (!credDir || !process.env.TELEGRAM_API_SOCKET) {
  console.error("worker: needs the gwkey credential and TELEGRAM_API_SOCKET");
  process.exit(1);
}
process.env.TELEGRAM_BOT_TOKEN = fs.readFileSync(path.join(credDir, "gwkey"), "utf8").trim();
// Only the owner: never inherit a shared allow-list.
delete process.env.TELEGRAM_ALLOWED_USER_IDS;
delete process.env.TELEGRAM_USER_IDS;
await import("./bot.js");
