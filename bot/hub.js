// Pulse LP router: one bot, one process, two engines (Solana here, EVM in evm/ loaded by
// pulse-evm.js). This file decides which engine gets each update. EVM buttons carry the
// "e:" prefix (added by the EVM engine) so both engines keep their own callback names.
// Mode (solana | evm) decides where plain text and slash commands go; pasting a CA of the other
// family switches mode on its own (0x… -> EVM, base58 mint -> Solana).
import fs from "fs";
import path from "path";
import { log } from "../logger.js";
import { HOME_LABEL, POSITIONS_LABEL, SETTINGS_LABEL } from "../telegram.js";

const DIR = process.env.STORE_DIR || ".";
const MODE_FILE = path.join(DIR, "hub-mode.json");
let _evm = null; // { handleUpdate(update) } from pulse-evm.js, null = Solana only
export function setEvmEngine(engine) { _evm = engine; }
/** EVM updates still queued or running (0 when the engine is off). */
export const evmPending = () => (_evm?.pending ? _evm.pending() : 0);

// Chain toggle left of 🏠 Home / 📊 Positions. It shows the chain a tap switches TO:
// on EVM it reads "◎ SOL", on Solana "⟠ EVM". Logo + text so Telegram does not render the
// tap as a big emoji.
export const SOL_LOGO = "◎";
export const EVM_LOGO = "⟠";
export const TO_SOL_LABEL = "◎ SOL";
export const TO_EVM_LABEL = "⟠ EVM";
const OLD_LABELS = new Set(["◎", "⟠", "◎ ⇄ ⟠"]);
export const toggleLabel = (mode) => (mode === "evm" ? TO_SOL_LABEL : TO_EVM_LABEL);
export const replyKeyboard = (mode) => ({
  // ⚙️ Settings sits alone on the bottom row.
  keyboard: [[{ text: toggleLabel(mode) }, { text: HOME_LABEL }, { text: POSITIONS_LABEL }], [{ text: SETTINGS_LABEL }]],
  resize_keyboard: true,
  is_persistent: true,
});

export const HUB_BUTTONS = [[{ text: "◎ Solana", callback_data: "hub:sol" }, { text: "🔷 EVM", callback_data: "hub:evm" }]];
export const HUB_TEXT = "⚡ Pulse LP\nPilih chain:";

const EVM_HEX = /^0x([a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/;
const SOL_MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export const hubEnabled = () => Boolean(_evm);

let _mode = null;
export function getMode() {
  if (_mode) return _mode;
  try { _mode = JSON.parse(fs.readFileSync(MODE_FILE, "utf8")).mode === "evm" ? "evm" : "solana"; }
  catch { _mode = "solana"; }
  return _mode;
}
export function setMode(mode) {
  _mode = mode === "evm" ? "evm" : "solana";
  try { fs.writeFileSync(MODE_FILE, JSON.stringify({ mode: _mode }), { mode: 0o600 }); }
  catch (e) { log("hub_warn", `mode save failed: ${e.message}`); }
  return _mode;
}

export async function forwardToEvm(update) {
  if (!_evm) throw new Error("EVM engine not running");
  _evm.handleUpdate(update);
}

const withCallbackData = (update, data) => ({ ...update, callback_query: { ...update.callback_query, data } });
// A rewritten slash command needs a bot_command entity, or the EVM bot (grammY) treats it as
// plain text and ignores it (🏠 Home -> "/evm" did nothing).
const withText = (update, text) => {
  const cmd = text.startsWith("/") ? text.split(/\s+/)[0] : null;
  const entities = cmd ? [{ type: "bot_command", offset: 0, length: cmd.length }] : undefined;
  const message = { ...update.message, text };
  if (entities) message.entities = entities; else delete message.entities;
  return { ...update, message };
};

/**
 * Where an authorized update goes. Pure: returns an action, the caller performs it.
 *   { to: "evm", update }     forward (maybe rewritten)
 *   { to: "picker", edit }    show the Solana / EVM picker
 *   { to: "solana", mode? }   let the Solana bot handle it (mode = switch first)
 */
export function routeUpdate(update, mode) {
  const cb = update.callback_query;
  if (cb) {
    const data = String(cb.data || "");
    if (data.startsWith("e:")) return { to: "evm", update, mode: "evm" };
    if (data === "hub:menu") return { to: "picker", edit: true };
    if (data === "hub:tog") return { to: "toggle", mode: mode === "evm" ? "solana" : "evm" };
    if (data === "hub:evm") return { to: "evm", update: withCallbackData(update, "e:evm:menu"), mode: "evm" };
    if (data === "hub:sol") return { to: "solana", mode: "solana", menu: true };
    return { to: "solana" };
  }
  const msg = update.message;
  if (!msg) return { to: "solana" };
  const text = String(msg.text || "").trim();
  const cmd = text.startsWith("/") ? text.split(/\s+/)[0].toLowerCase().replace(/@.*$/, "") : null;
  if (text === TO_SOL_LABEL) return { to: "toggle", mode: "solana" };
  if (text === TO_EVM_LABEL) return { to: "toggle", mode: "evm" };
  if (OLD_LABELS.has(text)) return { to: "toggle", mode: mode === "evm" ? "solana" : "evm" };
  // 🏠 Home opens the menu of the chain the toggle is on.
  if (text === HOME_LABEL) return mode === "evm" ? { to: "evm", update: withText(update, "/evm"), mode: "evm" } : { to: "solana", menu: true };
  // ⚙️ Settings opens the settings of the chain the toggle is on.
  if (text === SETTINGS_LABEL) return mode === "evm" ? { to: "evm", update: withText(update, "/settings"), mode: "evm" } : { to: "solana" };
  if (cmd === "/start") {
    return { to: "picker", edit: false, keyboard: true };
  }
  if (cmd === "/evm") return { to: "evm", update, mode: "evm" };
  if (cmd === "/solana") return { to: "solana", mode: "solana", menu: true };
  if (EVM_HEX.test(text) && mode === "solana") return { to: "evm", update, mode: "evm" };
  if (mode === "evm") {
    // A Solana mint pasted while on EVM goes back to Solana. EVM keys are 0x hex, never base58.
    if (SOL_MINT.test(text) && !EVM_HEX.test(text)) return { to: "solana", mode: "solana" };
    if (cmd === "/menu") return { to: "evm", update: withText(update, "/evm"), mode: "evm" };
    return { to: "evm", update };
  }
  return { to: "solana" };
}
