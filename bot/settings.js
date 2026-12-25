import { sendMessage, sendMessageWithButtons, editMessageWithButtons, sendPhoto, downloadTelegramFile, deleteMessage } from "../telegram.js";
import { loadSettings, saveSettings } from "../store.js";
import { getSession } from "./session.js";
import { customBackgroundPath, saveCustomBackground, resetCustomBackground, renderPnlCard } from "./pnl-card.js";

const MENU_ROW = [{ text: "⬅️ Menu", callback_data: "menu" }];

function settingsText() {
  const s = loadSettings();
  return [
    "⚙️ Settings",
    `Amount presets: ${s.amountPresets.join(", ")} SOL`,
    `Range presets: ${s.rangePresets.map((r) => `-${r.down}%/+${r.up}%`).join(", ")}`,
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

async function editAmounts() {
  getSession().awaitingText = async (text) => {
    const nums = text.trim().split(/\s+/).map((x) => Number(x.replace(",", ".")));
    if (!nums.length || nums.some((n) => !Number.isFinite(n) || n <= 0)) {
      return sendMessageWithButtons("Input tidak valid — tidak ada yang diubah.", [MENU_ROW]);
    }
    const s = loadSettings();
    s.amountPresets = nums.slice(0, 4);
    saveSettings(s);
    return showSettings();
  };
  return sendMessage("Ketik preset amount baru, angka SOL dipisah spasi (maks 4), mis: 0.5 1 2");
}

async function editRanges() {
  getSession().awaitingText = async (text) => {
    const pairs = text.trim().split(/\s+/).map((p) => {
      const m = p.match(/^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/);
      return m ? { down: Number(m[1]), up: Number(m[2]) } : null;
    });
    if (!pairs.length || pairs.some((p) => !p || p.down <= 0 || p.down >= 100)) {
      return sendMessageWithButtons("Input tidak valid — tidak ada yang diubah.", [MENU_ROW]);
    }
    const s = loadSettings();
    s.rangePresets = pairs.slice(0, 4);
    saveSettings(s);
    return showSettings();
  };
  return sendMessage("Ketik preset range baru, format down/up dipisah spasi (maks 4), mis: 5/3 10/3 20/3");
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
