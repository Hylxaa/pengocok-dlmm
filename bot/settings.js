import { sendMessage, sendMessageWithButtons, editMessageWithButtons, sendPhoto, downloadTelegramFile, deleteMessage } from "../telegram.js";
import { loadSettings, saveSettings } from "../store.js";
import { getSession } from "./session.js";
import { MAX_PRESETS, parseAmountPresets, parseRangePresets, rangePresetLabel } from "./presets.js";
import { customBackgroundPath, saveCustomBackground, resetCustomBackground, renderPnlCard } from "./pnl-card.js";

const MENU_ROW = [{ text: "⬅️ Menu", callback_data: "menu" }];

function settingsText() {
  const s = loadSettings();
  return [
    "⚙️ Settings",
    `Amount presets: ${s.amountPresets.join(", ")} SOL`,
    `Range presets: ${s.rangePresets.map(rangePresetLabel).join(", ")}`,
    `Card background: Win ${customBackgroundPath("win") ? "custom" : "default"} · Lose ${customBackgroundPath("lose") ? "custom" : "default"}`,
    `Auto PnL card saat exit: ${s.autoPnlCard !== false ? "ON" : "OFF"}`,
  ].join("\n");
}

const settingsButtons = () => [
  [{ text: "✏️ Amount presets", callback_data: "set:amt" },
   { text: "✏️ Range presets", callback_data: "set:rng" }],
  [{ text: "🖼️ Card background", callback_data: "set:bg" }],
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
  durationText: "1j 12m", strategy: "Bid-Ask", bins: 70, exitLabel: "PREVIEW", inRange: true,
  candles: Array.from({ length: 60 }, (_, i) => {
    const b = 1e-5 * (1 + 0.15 * Math.sin(i / 7) + i * 0.004);
    return { t: 1_700_000_000 + i * 60, o: b, c: b * (1 + (i % 3 === 0 ? -0.01 : 0.012)), h: b * 1.02, l: b * 0.985 };
  }),
  entryTime: 1_700_000_000 + 18 * 60, exitTime: 1_700_000_000 + 59 * 60,
};
SAMPLE.entryPrice = SAMPLE.candles[18].c;
SAMPLE.exitPrice = SAMPLE.candles[59].c;
const sampleFor = (kind) => kind === "lose"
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
      { text: "👁️ Preview", callback_data: `set:bgpv:${k}` },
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
  );
}
