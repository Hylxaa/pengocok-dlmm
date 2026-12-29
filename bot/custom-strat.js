// Custom DLMM Pro strategies saved in Settings (drawn shapes, see engine/mix.js), and the strategy
// choices every screen shows. Built-ins keep their short codes; a custom is referenced in buttons
// by its stable id (never by list position), and stored on positions / Auto as its shape key.
import { loadSettings, saveSettings } from "../store.js";
import { shapeKey, parseShape, shapeText } from "../engine/mix.js";

export const MAX_CUSTOM = 8;
export const MAX_NAME = 16;

const BUILTIN = [
  { key: "spot", code: "sp", label: "Spot" },
  { key: "curve", code: "cv", label: "Curve" },
  { key: "bid_ask", code: "ba", label: "Bid-Ask" },
  { key: "wave", code: "wv", label: "Wave" },
];

export const listCustom = () => (loadSettings().customStrats || []).filter((c) => parseShape(c.key));

/** Name of a saved custom with this shape key, else the shape preview itself. */
export function customLabel(key) {
  const c = listCustom().find((x) => x.key === key);
  if (c) return c.name;
  const h = parseShape(key);
  return h ? `Custom ${shapeText(h)}` : null;
}

/** Strategy choices for a pool kind: built-ins (classic has no Wave), then customs on Pro. */
export function strategyChoices(kind) {
  const pro = kind === "pro";
  const out = BUILTIN.filter((b) => pro || b.key !== "wave").map((b) => ({ ...b }));
  if (pro) for (const c of listCustom()) out.push({ key: c.key, code: c.id, label: c.name });
  return out;
}

/** Button code -> strategy key (built-in code, custom id, or a key that is already valid). */
export function resolveStrategy(code) {
  const b = BUILTIN.find((x) => x.code === code || x.key === code);
  if (b) return b.key;
  const c = listCustom().find((x) => x.id === code);
  if (c) return c.key;
  return parseShape(code) ? code : null;
}

/** Strategy key -> button code. */
export function codeOf(key) {
  const b = BUILTIN.find((x) => x.key === key);
  if (b) return b.code;
  return listCustom().find((x) => x.key === key)?.id || null;
}

/** Up to `n` buttons per row. */
export const chunk = (arr, n = 4) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

export function validName(name) {
  const t = String(name || "").trim().replace(/\s+/g, " ");
  if (!t || [...t].length > MAX_NAME) return null;
  return t;
}

/** Save a custom shape ({ sol, token } heights). Returns { ok, error, custom }. Same name replaces the old one. */
export function addCustom(name, shape) {
  const n = validName(name);
  if (!n) return { ok: false, error: `Nama 1-${MAX_NAME} huruf.` };
  const key = shapeKey(shape);
  if (!key) return { ok: false, error: "Sisi SOL dan token masing-masing butuh minimal 1 kotak." };
  const st = loadSettings();
  const list = (st.customStrats || []).filter((c) => c.name.toLowerCase() !== n.toLowerCase() && parseShape(c.key));
  if (list.length >= MAX_CUSTOM) return { ok: false, error: `Maks ${MAX_CUSTOM} custom strategy. Hapus satu dulu.` };
  const used = new Set(list.map((c) => c.id));
  let id;
  do id = `u${Math.random().toString(36).slice(2, 6)}`; while (used.has(id));
  const custom = { id, name: n, key };
  st.customStrats = [...list, custom];
  saveSettings(st);
  return { ok: true, custom };
}

export function removeCustom(id) {
  const st = loadSettings();
  const before = (st.customStrats || []).length;
  st.customStrats = (st.customStrats || []).filter((c) => c.id !== id);
  saveSettings(st);
  return st.customStrats.length < before;
}

/** "8 8 8 7 ..." or "8887..." -> 16 heights of one side, in the order typed (screen order), or null. */
export function parseHeights(text) {
  const t = String(text || "").trim();
  const parts = /^[0-8]{16}$/.test(t) ? [...t] : t.split(/[\s,]+/).filter(Boolean);
  if (parts.length !== 16 || !parts.every((x) => /^[0-8]$/.test(x))) return null;
  const h = parts.map(Number);
  return h.some((v) => v > 0) ? h : null;
}
