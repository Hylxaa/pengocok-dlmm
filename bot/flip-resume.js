// "🔁 Add ulang": what a flip left in the wallet when its add failed, per position.
// Stored in STORE_DIR/flip-resume.json (mode 0600) so the button still works after a restart.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FILE = () => path.join(process.env.STORE_DIR || path.join(__dirname, ".."), "flip-resume.json");

function read() {
  try {
    const d = JSON.parse(fs.readFileSync(FILE(), "utf8"));
    return d && typeof d === "object" ? d : {};
  } catch {
    return {};
  }
}
function write(d) {
  const tmp = `${FILE()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE());
}

/** { position: { pool, kind, side, strategy, wallet, name, resume, at } } */
export const getResume = (position) => read()[position] || null;
export function saveResume(position, rec) {
  const d = read();
  d[position] = { ...rec, at: new Date().toISOString() };
  write(d);
}
export function clearResume(position) {
  const d = read();
  if (!d[position]) return;
  delete d[position];
  write(d);
}
