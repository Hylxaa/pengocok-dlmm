import { sendMessage, sendMessageWithButtons, editMessageWithButtons, sendPhoto, downloadTelegramFile, deleteMessage, editHtmlWithButtons, sendHtmlWithButtons } from "../telegram.js";
import { loadSettings, saveSettings } from "../store.js";
import { getSession } from "./session.js";
import { MAX_PRESETS, parseAmountPresets, parseRangePresets, rangePresetLabel } from "./presets.js";
import { customBackgroundPath, saveCustomBackground, resetCustomBackground, renderPnlCard } from "./pnl-card.js";
import { listCustom, addCustom, removeCustom, parseHeights, validName, MAX_CUSTOM, MAX_NAME } from "./custom-strat.js";
import { CELLS, MAX_H, PRESETS, parseShape, shapeText, shapeChart, storeIndex, toggleBox } from "../engine/mix.js";

const MENU_ROW = [{ text: "⬅️ Menu", callback_data: "menu" }];

function settingsText() {
  const s = loadSettings();
  return [
    "⚙️ Settings",
    `Amount presets: ${s.amountPresets.join(", ")} SOL`,
    `Range presets: ${s.rangePresets.map(rangePresetLabel).join(", ")}`,
    `Card background: Win ${customBackgroundPath("win") ? "custom" : "default"} · Lose ${customBackgroundPath("lose") ? "custom" : "default"}`,
    `Auto PnL card saat exit: ${s.autoPnlCard !== false ? "ON" : "OFF"}`,
    `Custom strategy (Pro): ${listCustom().length ? listCustom().map((c) => c.name).join(", ") : "-"}`,
  ].join("\n");
}

const settingsButtons = () => [
  [{ text: "✏️ Amount presets", callback_data: "set:amt" },
   { text: "✏️ Range presets", callback_data: "set:rng" }],
  [{ text: "🖼️ Card background", callback_data: "set:bg" }],
  [{ text: "🎛️ Custom strategy", callback_data: "set:cs" }],
  [{ text: `🧾 Auto PnL card · ${loadSettings().autoPnlCard !== false ? "ON ✅" : "OFF ⛔"}`, callback_data: "set:apc" }],
  MENU_ROW,
];

function toggleAutoCard(msg) {
  const s = loadSettings();
  s.autoPnlCard = s.autoPnlCard === false;
  saveSettings(s);
  return showSettings(msg.messageId);
}

// ─── Card background (Win / Lose) ────────────────────────────────

const SAMPLE = {
  pair: "SAMPLE-SOL", depositUsd: 270.5, feesUsd: 3.21,
  durationText: "1j 12m", strategy: "Bid-Ask", bins: 70, exitLabel: "PREVIEW", kindLabel: "DLMM", inRange: true,
  // Smooth dip-and-recover shape (no zigzag), like a real bid-ask that filled and came back.
  candles: Array.from({ length: 60 }, (_, i) => {
    const px = (k) => 1e-5 * (1 + 0.12 * Math.sin(k / 9) - 0.18 * Math.exp(-(((k - 30) / 9) ** 2)) + k * 0.003);
    const o = px(i - 1), c = px(i);
    return { t: 1_700_000_000 + i * 60, o, c, h: Math.max(o, c) * 1.004, l: Math.min(o, c) * 0.996 };
  }),
  entryTime: 1_700_000_000 + 18 * 60, exitTime: 1_700_000_000 + 59 * 60,
};
SAMPLE.entryPrice = SAMPLE.candles[18].c;
// range wraps the whole sample so the preview reads IN RANGE honestly
SAMPLE.rangeLow = Math.min(...SAMPLE.candles.map((c) => c.c)) * 0.97;
SAMPLE.rangeHigh = Math.max(...SAMPLE.candles.map((c) => c.c)) * 1.03;
SAMPLE.exitPrice = SAMPLE.candles[59].c;
export const sampleFor = (kind) => kind === "lose"
  ? { ...SAMPLE, win: false, pnlUsd: -8.76, pnlPct: -3.24, exitValueUsd: 261.74 }
  : { ...SAMPLE, win: true, pnlUsd: 12.34, pnlPct: 4.56, exitValueUsd: 282.84 };

const KIND = { w: "win", l: "lose" };
const KIND_LABEL = { win: "🟢 Win", lose: "🔴 Lose" };
const status = (kind) => (customBackgroundPath(kind) ? "custom" : "default");

const BG_BUTTONS = () => [
  ...["win", "lose"].map((kind) => {
    const k = kind === "win" ? "w" : "l";
    return [
      { text: `📤 ${KIND_LABEL[kind]}`, callback_data: `set:bgup:${k}` },
      { text: "Preview", callback_data: `set:bgpv:${k}` },
      ...(customBackgroundPath(kind) ? [{ text: "♻️ Reset", callback_data: `set:bgrs:${k}` }] : []),
    ];
  }),
  [{ text: "⬅️ Settings", callback_data: "set" }],
];

function showBackground(msg) {
  const text = [
    "🖼️ Card background",
    `${KIND_LABEL.win} (profit) · ${status("win")}`,
    `${KIND_LABEL.lose} (loss) · ${status("lose")}`,
    "Card profit pakai gambar Win, card loss pakai gambar Lose. Ukuran paling pas 1200x675 (16:9); gambar lain di-crop otomatis ke tengah.",
  ].join("\n");
  return msg?.messageId ? editMessageWithButtons(text, msg.messageId, BG_BUTTONS()) : sendMessageWithButtons(text, BG_BUTTONS());
}

function askBackground(_msg, code) {
  const kind = KIND[code] || "win";
  const handler = async (_text, msg) => {
    if (!msg?.photoFileId) return sendMessageWithButtons("Itu bukan gambar, background tidak diubah.", BG_BUTTONS());
    try {
      const buf = await downloadTelegramFile(msg.photoFileId);
      const { width, height } = await saveCustomBackground(buf, kind);
      await deleteMessage(msg.message_id).catch(() => null);
      const png = await renderPnlCard(sampleFor(kind));
      await sendPhoto(png, `✅ Background ${KIND_LABEL[kind]} diganti (${width}x${height}). Ini preview-nya.`);
    } catch (e) {
      return sendMessageWithButtons(`❌ Gagal pakai gambar: ${e.message}`, BG_BUTTONS());
    }
    return showBackground();
  };
  handler.acceptsPhoto = true;
  getSession().awaitingText = handler;
  return sendMessage(`Kirim gambar background ${KIND_LABEL[kind]} sekarang (foto atau file gambar).`);
}

async function previewBackground(_msg, code) {
  const kind = KIND[code] || "win";
  const png = await renderPnlCard(sampleFor(kind));
  await sendPhoto(png, `🖼️ Preview ${KIND_LABEL[kind]} · background ${status(kind)}`);
  return null;
}

function resetBackground(msg, code) {
  resetCustomBackground(KIND[code] || "win");
  return showBackground(msg);
}

async function showSettings(messageId = null) {
  if (messageId) return editMessageWithButtons(settingsText(), messageId, settingsButtons());
  return sendMessageWithButtons(settingsText(), settingsButtons());
}

// Same parsers as the deploy panel's ⚙️ Preset screen, so both editors accept the same input.
// After a valid value: the prompt, the typed reply and the old Settings screen are removed and a
// fresh Settings screen is sent at the bottom with a ✅ line, so the save is always visible.
// An invalid value keeps the prompt open and says why.
function askPreset(msg, prompt, parse, save, saved) {
  const settingsId = msg?.messageId || null;
  return sendMessage(prompt).then((p) => {
    const promptId = p?.result?.message_id;
    const handler = async (text, incoming) => {
      await deleteMessage(incoming?.message_id).catch(() => null);
      const v = parse(text);
      if (!v) {
        getSession().awaitingText = handler;
        return sendMessage("❌ Format salah, belum disimpan. Ketik lagi, contoh di pesan atas.");
      }
      const st = loadSettings();
      save(st, v);
      saveSettings(st);
      await deleteMessage(promptId).catch(() => null);
      if (settingsId) await deleteMessage(settingsId).catch(() => null);
      return sendMessageWithButtons(`✅ ${saved(v)}\n\n${settingsText()}`, settingsButtons());
    };
    getSession().awaitingText = handler;
    return p;
  });
}

export function editAmounts(msg) {
  return askPreset(msg,
    `Ketik preset amount baru, angka SOL dipisah spasi (maks ${MAX_PRESETS}), mis: 0.5 1 2`,
    parseAmountPresets,
    (st, v) => { st.amountPresets = v; },
    (v) => `Amount presets disimpan: ${v.join(", ")} SOL`);
}

export function editRanges(msg) {
  return askPreset(msg,
    `Ketik preset range baru (persen di bawah harga), dipisah spasi (maks ${MAX_PRESETS}), mis: -30% -50% -70%\nMau tambah di atas harga: -30%+5`,
    parseRangePresets,
    (st, v) => { st.rangePresets = v; },
    (v) => `Range presets disimpan: ${v.map(rangePresetLabel).join(", ")}`);
}

// ─── Custom strategy (DLMM Pro): drawn shape, like the Meteora web Shape editor ─────────────
// Two sides drawn separately: SOL (below price, left) and token (above price, right), 16 columns
// each, 8 boxes high. Tap a box: a filled box goes away (with the ones above it), an empty box
// fills the column up to it. Telegram allows 100 buttons, so one side shows 8 columns at a time.

let draft = null; // { name, shape: { sol, token }, side: "sol" | "token", page: 0 | 1 }
const HALF = CELLS / 2;
const FILL = { sol: "🟦", token: "🟪" };
const EMPTY = "▫️";

function csListView() {
  const list = listCustom();
  const lines = [
    "<b>🎛️ Custom strategy</b> · DLMM Pro",
    "Gambar bentuk likuiditas per kotak kayak editor Shape di Meteora web. Sisi SOL dan token diatur terpisah. Muncul di pilihan strategi deploy, reposition dan Withdraw &amp; Add pool Pro.",
    "",
    ...(list.length ? list.map((c, i) => `${i + 1}. <b>${esc(c.name)}</b>\n<code>${shapeText(parseShape(c.key))}</code>`) : ["Belum ada."]),
  ];
  const rows = list.map((c) => [{ text: `Edit ${c.name}`, callback_data: `set:csed:${c.id}` }, { text: "Hapus", callback_data: `set:csdel:${c.id}` }]);
  if (list.length < MAX_CUSTOM) rows.unshift([{ text: "+ Bikin baru", callback_data: "set:csnew" }]);
  rows.push([{ text: "⬅️ Settings", callback_data: "set" }]);
  return { text: lines.join("\n"), rows };
}

/**
 * Screen columns shown on the current page (8 of the 16, left to right). Columns are counted from
 * the price outward like bins: page 0 = kolom 1-8 (next to the price), page 1 = kolom 9-16. SOL
 * grows to the left of the price, token to the right.
 */
const pageCols = (d) => {
  const near = d.side === "sol" ? HALF : 0;
  const start = d.page === 0 ? near : HALF - near;
  return Array.from({ length: HALF }, (_, i) => start + i);
};

export function csEditView(d = draft) {
  const h = d.shape[d.side];
  const sol = d.side === "sol";
  const where = d.page === 0 ? "kolom 1-8 (dekat harga)" : "kolom 9-16 (jauh dari harga)";
  const lines = [
    `<b>🎛️ ${esc(d.name)}</b>`,
    `<pre>${shapeChart(d.shape)}\n${"SOL".padEnd(CELLS)}^${"token".padStart(CELLS)}</pre>`,
    `Edit <b>${sol ? "🟦 SOL" : "🟪 Token"}</b> · ${where}`,
    `Kolom 1 = paling dekat harga, ${sol ? "SOL melebar ke kiri" : "token melebar ke kanan"}. Satu sisi 16 kolom, tampil 8 per layar.`,
    "Sentuh kotak buat hapus / munculin. Kotak isi = hilang (sama kotak di atasnya), kotak kosong = kolomnya diisi sampai situ.",
  ];
  const rows = [];
  for (let r = MAX_H; r >= 1; r--) {
    rows.push(pageCols(d).map((c) => {
      const v = h[storeIndex(d.side, c)];
      return { text: v >= r ? FILL[d.side] : EMPTY, callback_data: `set:csb:${r}:${c}` };
    }));
  }
  // Paging right under the grid: the web grid has 16 columns per side, Telegram shows 8 at a time.
  // Same direction as the bins: SOL counts right to left from the price, token left to right.
  const near = { text: d.page === 0 ? "✅ Kolom 1-8" : (sol ? "Kolom 1-8 ▶" : "◀ Kolom 1-8"), callback_data: "set:csg:0" };
  const far = { text: d.page === 1 ? "✅ Kolom 9-16" : (sol ? "◀ Kolom 9-16" : "Kolom 9-16 ▶"), callback_data: "set:csg:1" };
  rows.push(sol ? [far, near] : [near, far]);
  rows.push([
    { text: sol ? "✅ 🟦 SOL" : "🟦 SOL", callback_data: "set:css:sol" },
    { text: sol ? "🟪 Token" : "✅ 🟪 Token", callback_data: "set:css:token" },
  ]);
  rows.push([{ text: "Spot", callback_data: "set:cspre:spot" }, { text: "Curve", callback_data: "set:cspre:curve" }, { text: "Bid-Ask", callback_data: "set:cspre:bid_ask" }]);
  rows.push([{ text: "✏️ Ketik angka", callback_data: "set:cstype" }, { text: "✏️ Nama", callback_data: "set:csname" }]);
  rows.push([{ text: "💾 Simpan", callback_data: "set:cssave" }, { text: "❌ Batal", callback_data: "set:cs" }]);
  return { text: lines.join("\n"), rows };
}

const esc = (t) => String(t ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

function showCs(msg) {
  draft = null;
  const v = csListView();
  return msg?.messageId ? editHtmlWithButtons(v.text, msg.messageId, v.rows) : sendHtmlWithButtons(v.text, v.rows);
}

function showCsEdit(msg) {
  if (!draft) return showCs(msg);
  const v = csEditView();
  return msg?.messageId ? editHtmlWithButtons(v.text, msg.messageId, v.rows) : sendHtmlWithButtons(v.text, v.rows);
}

function askLine(prompt, onValue) {
  return sendMessage(prompt).then((p) => {
    const promptId = p?.result?.message_id;
    const handler = async (text, incoming) => {
      await deleteMessage(incoming?.message_id).catch(() => null);
      const err = await onValue(text);
      if (err) {
        getSession().awaitingText = handler;
        return sendMessage(`❌ ${err} Ketik lagi.`);
      }
      await deleteMessage(promptId).catch(() => null);
      return null;
    };
    getSession().awaitingText = handler;
    return p;
  });
}

function csNew(msg) {
  return askLine(`Nama custom strategy (maks ${MAX_NAME} huruf), mis: sea`, async (text) => {
    const name = validName(text);
    if (!name) return `Nama 1-${MAX_NAME} huruf.`;
    draft = { name, shape: { sol: [...PRESETS.spot], token: [...PRESETS.spot] }, side: "sol", page: 0 };
    if (msg?.messageId) await deleteMessage(msg.messageId).catch(() => null);
    await showCsEdit();
    return null;
  });
}

function csEdit(msg, id) {
  const c = listCustom().find((x) => x.id === id);
  if (!c) return showCs(msg);
  draft = { name: c.name, shape: parseShape(c.key), side: "sol", page: 0 };
  return showCsEdit(msg);
}

const withDraft = (fn) => (msg, arg) => (draft ? fn(msg, arg) : showCs(msg));

/** "set:csb" arg = "<row 1..8>:<screen column 0..15>". */
const csBox = withDraft((msg, arg) => {
  const [r, c] = String(arg).split(":").map(Number);
  if (!(r >= 1 && r <= MAX_H && c >= 0 && c < CELLS)) return showCsEdit(msg);
  const h = draft.shape[draft.side];
  const i = storeIndex(draft.side, c);
  h[i] = toggleBox(h[i], r);
  return showCsEdit(msg);
});
const csSide = withDraft((msg, side) => {
  if (side === "sol" || side === "token") draft.side = side;
  return showCsEdit(msg);
});
const csPage = withDraft((msg, n) => {
  draft.page = Number(n) === 1 ? 1 : 0;
  return showCsEdit(msg);
});
const csPreset = withDraft((msg, key) => {
  if (PRESETS[key]) draft.shape[draft.side] = [...PRESETS[key]];
  return showCsEdit(msg);
});

const csType = withDraft((msg) => askLine(
  `Ketik ${CELLS} angka 0-${MAX_H} buat sisi ${draft.side === "sol" ? "SOL" : "token"}, urut kiri ke kanan kayak di gambar. Contoh: 8 8 8 8 8 7 6 5 4 3 3 3 4 5 6 7`,
  async (text) => {
    const typed = parseHeights(text);
    if (!typed) return `Harus ${CELLS} angka 0-${MAX_H}, minimal satu > 0.`;
    const h = Array(CELLS);
    typed.forEach((v, c) => { h[storeIndex(draft.side, c)] = v; });
    draft.shape[draft.side] = h;
    if (msg?.messageId) await deleteMessage(msg.messageId).catch(() => null);
    await showCsEdit();
    return null;
  },
));

const csName = withDraft((msg) => askLine(`Nama baru (maks ${MAX_NAME} huruf)`, async (text) => {
  const name = validName(text);
  if (!name) return `Nama 1-${MAX_NAME} huruf.`;
  draft.name = name;
  if (msg?.messageId) await deleteMessage(msg.messageId).catch(() => null);
  await showCsEdit();
  return null;
}));

async function csSave(msg) {
  if (!draft) return showCs(msg);
  const r = addCustom(draft.name, draft.shape);
  if (!r.ok) return { toast: r.error };
  draft = null;
  const v = csListView();
  await editHtmlWithButtons(`✅ <b>${esc(r.custom.name)}</b> disimpan.\n\n${v.text}`, msg.messageId, v.rows);
  return { toast: "Disimpan" };
}

function csDelete(msg, id) {
  removeCustom(id);
  return showCs(msg);
}

export function registerSettingsFlow({ commandHandlers, callbackHandlers }) {
  commandHandlers["/settings"] = () => showSettings();
  callbackHandlers.push(
    { prefix: "set", fn: (msg) => showSettings(msg.messageId) },
    { prefix: "set:amt", fn: editAmounts },
    { prefix: "set:rng", fn: editRanges },
    { prefix: "set:bg", fn: (msg) => showBackground(msg) },
    { prefix: "set:bgup", fn: askBackground },
    { prefix: "set:bgpv", fn: previewBackground },
    { prefix: "set:bgrs", fn: resetBackground },
    { prefix: "set:apc", fn: toggleAutoCard },
    { prefix: "set:cs", fn: showCs },
    { prefix: "set:csnew", fn: csNew },
    { prefix: "set:csed", fn: csEdit },
    { prefix: "set:csb", fn: csBox },
    { prefix: "set:css", fn: csSide },
    { prefix: "set:csg", fn: csPage },
    { prefix: "set:cspre", fn: csPreset },
    { prefix: "set:cstype", fn: csType },
    { prefix: "set:csname", fn: csName },
    { prefix: "set:cssave", fn: csSave, answersCallback: true },
    { prefix: "set:csdel", fn: csDelete },
  );
}
