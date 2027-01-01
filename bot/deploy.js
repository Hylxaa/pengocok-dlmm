import { sendMessage, sendMessageWithButtons, editMessageWithButtons, sendHtmlWithButtons, editHtmlWithButtons, deleteMessage } from "../telegram.js";
import { searchPools, searchProPools, getActiveBin, deployPosition } from "../engine/dlmm.js";
import { getWalletBalances } from "../engine/wallet.js";
import { loadSettings, saveSettings, addPosition } from "../store.js";
import { getSession, resetSession, resetSession as resetSessionNow } from "./session.js";
import config from "../config.js";
import { fmtNum, fmtUsd, shortAddr, txLine, strategyLabel } from "./format.js";
import { feeModeLabel } from "./pool-card.js";
import { getActiveColumnPro, deployPositionPro } from "../engine/dlmmPro.js";
import { log } from "../logger.js";
import { MAX_PRESETS, parseAmountPresets, parseRangePresets, rangePresetLabel, isRangePreset } from "./presets.js";
import { strategyChoices, resolveStrategy, chunk } from "./custom-strat.js";

export { MAX_PRESETS, parseAmountPresets, parseRangePresets, rangePresetLabel, isRangePreset };

const CANCEL_ROW = [{ text: "❌ Batal", callback_data: "cancel" }];

/** HH:MM:SS in WIB (Asia/Jakarta). */
export const wibTime = (d = new Date()) => d.toLocaleTimeString("en-GB", { timeZone: "Asia/Jakarta", hour12: false });
const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

async function askMint(msgOrId) {
  const s = getSession();
  s.step = "dep_mint";
  s.data = {};
  s.awaitingText = onMintInput;
  const text = "🚀 Deploy — paste token mint address:";
  const msg = typeof msgOrId === "object" ? msgOrId : msgOrId ? { messageId: msgOrId } : null;
  return replaceScreen(msg, text, [CANCEL_ROW]);
}

async function onMintInput(text) {
  const mint = text.trim();
  if (!BASE58_RE.test(mint)) {
    getSession().awaitingText = onMintInput;
    return sendMessage("Itu bukan address base58 yang valid. Paste ulang token mint:");
  }
  const status = await sendMessage("🔎 Searching for pools...");
  const statusId = status?.result?.message_id;
  const { classic, pro, errors } = await findPools(mint);
  if (!classic.length && !pro.length) {
    getSession().awaitingText = onMintInput;
    const why = errors.length ? `\n(${errors.join("; ")})` : "";
    const t = `Tidak ada pool DLMM / DLMM Pro untuk token itu. Coba mint lain:${why}`;
    return statusId ? editMessageWithButtons(t, statusId, [CANCEL_ROW]) : sendMessage(t);
  }
  const s = getSession();
  s.step = "dep_pool";
  s.data.pools = [...classic, ...pro];
  return showPoolPicker(classic, pro, errors, statusId);
}

/** Pool picker = one text table + pool number buttons. */
async function showPoolPicker(classic, pro, errors = [], replaceId = null) {
  const rows = poolButtons(classic, pro);
  const html = poolListHtml(classic, pro, errors);
  const sent = replaceId ? await editHtmlWithButtons(html, replaceId, rows) : await sendHtmlWithButtons(html, rows);
  if (sent) return sent;
  // Telegram rejected the formatted text: never leave the user stuck on "Searching…".
  const plain = html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  return replaceId ? editMessageWithButtons(plain, replaceId, rows) : sendMessageWithButtons(plain, rows);
}

/** Replace the screen behind a tapped button: photos cannot be edited into text, so resend. */
async function replaceScreen(msg, text, rows, { html = false } = {}) {
  if (msg?.isPhoto) {
    await deleteMessage(msg.messageId).catch(() => null);
    return html ? sendHtmlWithButtons(text, rows) : sendMessageWithButtons(text, rows);
  }
  if (!msg?.messageId) return html ? sendHtmlWithButtons(text, rows) : sendMessageWithButtons(text, rows);
  return html ? editHtmlWithButtons(text, msg.messageId, rows) : editMessageWithButtons(text, msg.messageId, rows);
}

// ─── Pool picker: DLMM left column, DLMM Pro right column, each sorted by TVL ─

const POOLS_PER_KIND = 6;

/** Keep pools that actually hold `mint`, sort by TVL (largest first), cap the list. */
export function rankPools(pools, mint, limit = POOLS_PER_KIND) {
  return (pools || [])
    .filter((p) => p.pool && (!p.token_x?.mint || !mint || p.token_x.mint === mint || p.token_y?.mint === mint))
    .sort((a, b) => (Number(b.tvl) || 0) - (Number(a.tvl) || 0))
    .slice(0, limit);
}

async function findPools(mint) {
  const errors = [];
  const [c, p] = await Promise.all([
    searchPools({ query: mint, limit: 20 }).catch((e) => { errors.push(`DLMM: ${e.message}`); return { pools: [] }; }),
    searchProPools({ query: mint, limit: 20 }).catch((e) => { errors.push(`Pro: ${e.message}`); return { pools: [] }; }),
  ]);
  return { classic: rankPools(c.pools, mint), pro: rankPools(p.pools, mint), errors };
}

/** $10.6K / $1.2M / $9 like the reference. */
export function compactUsd(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return "-";
  const fmt = (x, s) => `$${Number(x.toFixed(x >= 100 ? 0 : 1))}${s}`;
  if (n >= 1e9) return fmt(n / 1e9, "B");
  if (n >= 1e6) return fmt(n / 1e6, "M");
  if (n >= 1e3) return fmt(n / 1e3, "K");
  return n >= 1 ? `$${Math.round(n)}` : "<$1";
}

const esc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const pct = (v) => (v == null || !Number.isFinite(Number(v)) ? "-" : `${Number(Number(v).toFixed(2))}%`);

/**
 * Pool list as one compact table (one row per pool) inside <pre>, so the columns line up on a
 * phone. Section rows split DLMM (bin step) and DLMM Pro (tick spacing). Fee token mode goes in
 * the header when every pool shares it; otherwise rows paying fees only in the quote get a "Q".
 */
/** Pad to `n` and always keep one space after the value, so long values never touch. */
const padR = (v, n) => `${String(v)} `.padEnd(n);
export function poolListHtml(classic, pro, errors = []) {
  const all = [...classic, ...pro];
  const names = [...new Set(all.map((p) => p.name).filter(Boolean))];
  const modes = new Set(all.map((p) => p.collect_fee_mode).filter((m) => m === 0 || m === 1));
  const mixedModes = modes.size > 1;
  const multiPair = names.length > 1;
  const quoteOf = (p) => p.token_y?.symbol || String(p.name || "").split("-")[1] || "?";
  const head = [`🚀 <b>Pilih pool</b>${names.length === 1 ? ` · <b>${esc(names[0])}</b>` : ""}`];
  if (modes.size === 1) head.push(`Fee masuk: <b>${esc(feeModeLabel(all.find((p) => p.collect_fee_mode != null)))}</b>`);
  else if (mixedModes) {
    const quotes = [...new Set(all.filter((p) => p.collect_fee_mode === 1).map(quoteOf))].join("/");
    head.push(`<b>Q</b> = fee cuma masuk ${esc(quotes || "quote")}. Tanpa Q = fee masuk token + ${esc(quotes || "quote")}.`);
  }
  // "#" column: "1." or "3.Q"; widened when there are 10+ pools.
  const numW = all.length >= 10 ? (mixedModes ? 6 : 4) : mixedModes ? 5 : 3;
  const cols = (n, step, fee, tvl, vol, f24, q) =>
    `${padR(n, numW)}${multiPair ? padR(q, 5) : ""}${padR(step, 5)}${padR(fee, 6)}${padR(tvl, 7)}${padR(vol, 7)}${f24}`;
  const rule = (title) => `── ${title} ${"─".repeat(Math.max(2, (multiPair ? 34 : 29) + numW - 3 - title.length))}`;
  const rows = [cols("#", "Step", "Fee", "TVL", "Vol24", "Fee24", "Pair")];
  let n = 0;
  const line = (p, step) => {
    n += 1;
    const tag = `${n}.${mixedModes && p.collect_fee_mode === 1 ? "Q" : ""}`;
    rows.push(cols(tag, step ?? "-", pct(p.fee_pct), compactUsd(p.tvl), compactUsd(p.volume_24h), compactUsd(p.fees_24h), quoteOf(p)));
  };
  rows.push(rule("DLMM · bin"));
  if (classic.length) classic.forEach((p) => line(p, p.bin_step));
  else rows.push("Tidak ada pool DLMM");
  rows.push("", "═".repeat(Math.max(...rows.map((l) => [...l].length))), "", rule("DLMM PRO · tick"));
  if (pro.length) pro.forEach((p) => line(p, p.tick_spacing));
  else rows.push("Tidak ada pool DLMM Pro");
  const out = [...head, `<pre>${esc(rows.join("\n"))}</pre>`, "Tap nomor pool di bawah untuk pilih."];
  if (errors.length) out.push(`⚠️ <i>${esc(errors.join("; "))}</i>`);
  return out.join("\n");
}

/** Holds the empty half of a button row so DLMM stays left and Pro stays right. */
const FILLER = { text: "—", callback_data: "dep:nop" };
export function poolButtons(classic, pro) {
  const left = classic.map((p, i) => ({ text: `${i + 1}. ${p.name} (bin ${p.bin_step ?? "-"})`, callback_data: `dep:pool:${p.pool}` }));
  const right = pro.map((p, i) => ({ text: `${classic.length + i + 1}. ${p.name} (tick ${p.tick_spacing ?? "-"})`, callback_data: `dep:pool:${p.pool}` }));
  const rows = [];
  // Only one kind exists: one column, no fillers needed.
  if (!left.length || !right.length) for (const b of [...left, ...right]) rows.push([b]);
  else for (let i = 0; i < Math.max(left.length, right.length); i++) rows.push([left[i] || FILLER, right[i] || FILLER]);
  rows.push([{ text: "⬅️ Menu", callback_data: "menu" }, { text: "↩️ Back", callback_data: "dep" }]);
  return rows;
}

async function onPool(msg, address) {
  const s = getSession();
  const pool = s.data.pools?.find((p) => p.pool === address);
  if (!pool) return sendMessage("Sesi kadaluarsa — mulai lagi dari /menu.");
  const st = loadSettings();
  s.data.pool = pool;
  s.data.strategy = s.data.strategy || config.strategy.strategy || "spot";
  // Wave is Pro-only: drop it when the user goes back and picks a classic DLMM pool.
  if (!stratsFor(pool).some(([k]) => k === s.data.strategy)) s.data.strategy = "spot";
  s.data.amount_sol = s.data.amount_sol || st.amountPresets[0];
  s.data.range = s.data.range || { type: "pct", pct: st.rangePresets[0]?.down ?? 30, up: st.rangePresets[0]?.up ?? 0 };
  return showPanel(msg);
}

/** Price step per bin in basis points. Pro: one bin = one tick column (1.0001^spacing). */
export function stepBps(pool) {
  if (pool?.kind === "pro") return ((1.0001 ** Number(pool.tick_spacing)) - 1) * 10000;
  return Number(pool?.bin_step);
}

async function onPoolBack(msg) {
  const d = getSession().data;
  const pools = d.pools || [];
  if (!pools.length) return askMint(msg);
  const classic = pools.filter((p) => p.kind !== "pro"), pro = pools.filter((p) => p.kind === "pro");
  if (msg?.messageId) await deleteMessage(msg.messageId).catch(() => null);
  return showPoolPicker(classic, pro);
}

// ─── Deploy panel: strategy, amount and range on one screen ─────

/** Wave and custom mixes only exist on DLMM Pro (Meteora web strategy list: spot, curve, bidAsk, wave + custom). */
// Deploy panel keeps its own order (Spot, Bid-Ask, Curve, Wave), customs after.
const DEPLOY_ORDER = ["spot", "bid_ask", "curve", "wave"];
const stratsFor = (pool) => strategyChoices(pool?.kind)
  .map((c, i) => ({ c, o: DEPLOY_ORDER.includes(c.key) ? DEPLOY_ORDER.indexOf(c.key) : 10 + i }))
  .sort((x, y) => x.o - y.o)
  .map(({ c }) => [c.key, c.label, c.code]);
const on = (sel, label) => (sel ? `✅ ${label}` : label);

/** % price drop covered by `bins` bins below the active bin: 1 - (1 + step/10000)^-bins. */
export function pctForBins(bins, binStep) {
  const s = Number(binStep) / 10000;
  if (!(s > 0) || !(Number(bins) > 0)) return null;
  return (1 - (1 + s) ** -Number(bins)) * 100;
}

/** Bins needed below the active bin to cover a `pct` % drop for this bin step. */
export function binsForPct(pct, binStep) {
  const s = Number(binStep) / 10000;
  const p = Number(pct) / 100;
  if (!(s > 0) || !(p > 0) || p >= 1) return null;
  return Math.ceil(-Math.log(1 - p) / Math.log(1 + s));
}

const pct1 = (v) => (v == null ? "-" : `${Number(v.toFixed(v >= 10 ? 0 : 1))}%`);

export function rangeText(range, binStep) {
  if (range?.type === "bin") {
    const p = pctForBins(range.bins, binStep);
    return `${range.bins} bin${range.up ? ` + ${range.up} atas` : ""} ≈ -${pct1(p)}`;
  }
  const b = binsForPct(range?.pct, binStep);
  return `-${range?.pct}%${range?.up ? ` / +${range.up}%` : ""} ≈ ${b ?? "-"} bin`;
}

export function panelHtml(d, settings) {
  const pro = d.pool.kind === "pro";
  const step = stepBps(d.pool);
  const head = pro
    ? `⚡ DLMM Pro · Tick spacing <b>${d.pool.tick_spacing ?? "-"}</b> (1 bin = ${pct1(step / 100)}) · Base fee <b>${pct(d.pool.fee_pct)}</b> · TVL <b>${esc(compactUsd(d.pool.tvl))}</b>`
    : `Bin step <b>${d.pool.bin_step ?? "-"}</b> · Base fee <b>${pct(d.pool.fee_pct)}</b> · TVL <b>${esc(compactUsd(d.pool.tvl))}</b>`;
  return [
    `🚀 <b>Deploy · ${esc(d.pool.name)}</b>`,
    head,
    "────────────────────────",
    `🎯 Strategi · <b>${esc(strategyLabel(d.strategy))}</b>`,
    `💰 Amount · <b>${d.amount_sol} SOL</b>`,
    `📐 Range · <b>${esc(rangeText(d.range, step))}</b> (di bawah harga)`,
    ...balanceLines(d, pro),
  ].join("\n");
}

/** SOL needed for a deploy: amount + gas reserve (+ Pro NFT / tick array rent, refunded on exit). */
export const deployNeed = (d, pro = d?.pool?.kind === "pro") => Number(d.amount_sol) + Number(config.management.gasReserve || 0) + (pro ? 0.03 : 0);

/** Wallet line of the deploy panel. `d.balance` = { sol } from the last balance read, or missing. */
function balanceLines(d, pro) {
  const b = d.balance;
  if (!b || !Number.isFinite(b.sol)) return ["────────────────────────", "👛 Balance · <i>gagal dibaca</i>"];
  const need = deployNeed(d, pro);
  const lines = ["────────────────────────", `👛 Balance · <b>${fmtNum(b.sol, 4)} SOL</b>`];
  if (b.sol < need) lines.push(`⚠️ Kurang <b>${fmtNum(need - b.sol, 4)} SOL</b> buat amount ini (butuh ${fmtNum(need, 4)} termasuk gas${pro ? " + sewa posisi" : ""})`);
  return lines;
}

/** One range row: each preset shows % and the bins it means for this pool, plus one custom button. */
export function panelButtons(d, settings) {
  const r = d.range || {};
  const step = stepBps(d.pool);
  const amtCustom = !settings.amountPresets.includes(d.amount_sol);
  const preset = settings.rangePresets.some((x) => isRangePreset(r, x));
  const customLabel = r.type === "bin" ? `✏️ ${r.bins}b` : `✏️ ${r.pct}%`;
  return [
    ...chunk(stratsFor(d.pool).map(([k, label, code]) => ({ text: on(d.strategy === k, label), callback_data: `dep:st:${code}` }))),
    [
      ...settings.amountPresets.map((a, i) => ({ text: on(!amtCustom && d.amount_sol === a, `${a} SOL`), callback_data: `dep:am:${i}` })),
      { text: on(amtCustom, amtCustom ? `✏️ ${d.amount_sol}` : "✏️ SOL"), callback_data: "dep:am:c" },
    ],
    [
      ...settings.rangePresets.map((x, i) => ({
        text: on(isRangePreset(r, x), `${rangePresetLabel(x)} · ${binsForPct(x.down, step) ?? "-"}b`),
        callback_data: `dep:rg:${i}`,
      })),
      { text: on(!preset, preset ? "✏️ Range" : customLabel), callback_data: "dep:rg:c" },
    ],
    [{ text: "⚙️ Preset amount & range", callback_data: "dep:ps" }],
    [{ text: "✅ Lanjut", callback_data: "dep:ok" }],
    [{ text: "↩️ Pilih pool", callback_data: "dep:back" }, { text: "❌ Batal", callback_data: "cancel" }],
  ];
}

// ─── Preset: change which amount / range buttons the panel shows ─────

export function presetView(settings, pool) {
  const step = stepBps(pool);
  const amt = settings.amountPresets.map((a) => `${a} SOL`).join(" · ");
  const rng = settings.rangePresets.map((r) => `${rangePresetLabel(r)} (${binsForPct(r.down, step) ?? "-"}b)`).join(" · ");
  return {
    text: [
      "⚙️ <b>Preset amount &amp; range</b>",
      "Ganti tombol pilihan cepat di panel deploy.",
      "────────────────────────",
      `💰 Amount · <b>${esc(amt)}</b>`,
      `📐 Range · <b>${esc(rng)}</b>`,
    ].join("\n"),
    rows: [
      [{ text: "✏️ Ubah amount", callback_data: "dep:ps:a" }, { text: "✏️ Ubah range", callback_data: "dep:ps:r" }],
      [{ text: "⬅️ Kembali ke deploy", callback_data: "dep:edit" }],
    ],
  };
}

async function onPreset(msg, arg) {
  const s = getSession();
  if (!s.data.pool) return expired();
  s.awaitingText = null;
  if (msg?.messageId) s.data.panelId = msg.messageId;
  const back = () => {
    const v = presetView(loadSettings(), s.data.pool);
    return replaceScreen(panelMsg(), v.text, v.rows, { html: true });
  };
  if (arg === "a") {
    return askCustomThen(`✏️ Ketik amount baru, dipisah spasi (maks ${MAX_PRESETS}):\n0.5 1 2`, (t) => {
      const v = parseAmountPresets(t);
      return v ? () => { const st = loadSettings(); st.amountPresets = v; saveSettings(st); } : null;
    }, back);
  }
  if (arg === "r") {
    return askCustomThen(`✏️ Ketik range baru (persen di bawah harga), dipisah spasi (maks ${MAX_PRESETS}):\n-30% -50% -70%\nMau tambah di atas harga: -30%+5`, (t) => {
      const v = parseRangePresets(t);
      return v ? () => { const st = loadSettings(); st.rangePresets = v; saveSettings(st); } : null;
    }, back);
  }
  return back();
}

async function showPanel(msg) {
  const s = getSession();
  s.step = "dep_panel";
  s.awaitingText = null;
  const st = loadSettings();
  // Balance comes from the 30 s wallet cache; a slow or failed read never blocks the panel.
  const bal = await Promise.race([
    getWalletBalances({}).catch(() => null),
    new Promise((r) => setTimeout(() => r(null), 2500)),
  ]);
  if (bal && !bal.error && Number.isFinite(bal.sol)) s.data.balance = { sol: bal.sol };
  else if (!s.data.balance) s.data.balance = null;
  const res = await replaceScreen(msg, panelHtml(s.data, st), panelButtons(s.data, st), { html: true });
  const id = res?.result?.message_id;
  if (id) s.data.panelId = id;
  else if (msg?.messageId && !msg.isPhoto) s.data.panelId = msg.messageId;
  return res;
}

const panelMsg = () => ({ messageId: getSession().data.panelId });
const expired = () => sendMessage("Sesi kadaluarsa — mulai lagi dari /menu.");

async function onPanelStrategy(msg, key) {
  const s = getSession();
  if (!s.data.pool) return expired();
  const k = resolveStrategy(key);
  if (stratsFor(s.data.pool).some(([x]) => x === k)) s.data.strategy = k;
  return showPanel(msg);
}

/** One-line prompt; prompt and reply are removed, then `after()` redraws the screen. */
async function askCustomThen(text, parse, after) {
  const s = getSession();
  const prompt = await sendMessage(text);
  const promptId = prompt?.result?.message_id;
  const handler = async (input, incoming) => {
    const v = parse(String(input || "").trim());
    await deleteMessage(incoming?.message_id).catch(() => null);
    if (v == null) {
      s.awaitingText = handler;
      return null; // keep the prompt, wait for a valid value
    }
    await deleteMessage(promptId).catch(() => null);
    v();
    return after();
  };
  s.awaitingText = handler;
  return prompt;
}

/** One-line prompt for a custom value; the prompt and the reply are removed afterwards. */
async function askCustom(text, parse) {
  const s = getSession();
  const prompt = await sendMessage(text);
  const promptId = prompt?.result?.message_id;
  const handler = async (input, incoming) => {
    const v = parse(String(input || "").trim());
    await deleteMessage(incoming?.message_id).catch(() => null);
    if (v == null) {
      s.awaitingText = handler;
      return null; // keep the prompt, wait for a valid value
    }
    await deleteMessage(promptId).catch(() => null);
    v();
    return showPanel(panelMsg());
  };
  s.awaitingText = handler;
  return prompt;
}

export function parseAmount(t) {
  const n = Number(t.replace(",", "."));
  return Number.isFinite(n) && n > 0 && n < 100_000 ? n : null;
}
export function parseBins(t) {
  const m = t.match(/^(\d{1,4})(?:\s+(\d{1,4}))?$/);
  if (!m) return null;
  const below = Number(m[1]), up = Number(m[2] ?? 0);
  return below > 0 && below + up <= 1400 ? { below, up } : null;
}
export function parsePct(t) {
  const m = t.replace(/[%\s-]/g, " ").trim().replace(",", ".").match(/^(\d+(?:\.\d+)?)(?:\s+(\d+(?:\.\d+)?))?$/);
  if (!m) return null;
  const down = Number(m[1]), up = Number(m[2] ?? 0);
  return down > 0 && down < 100 && up >= 0 && up < 1000 ? { down, up } : null;
}

async function onPanelAmount(msg, arg) {
  const s = getSession();
  if (!s.data.pool) return expired();
  if (arg === "c") {
    return askCustom("✏️ Ketik jumlah SOL (mis. 0.75):", (t) => {
      const n = parseAmount(t);
      return n == null ? null : () => { s.data.amount_sol = n; };
    });
  }
  const a = loadSettings().amountPresets[Number(arg)];
  if (a) s.data.amount_sol = a;
  return showPanel(msg);
}

/** Custom range: `35` or `35%` = percent, `40b` / `40 bin` = bins. Optional second number = above price. */
export function parseRange(t) {
  const s = String(t).toLowerCase().replace(",", ".").replace(/[-+]/g, " ").trim();
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(%|b|bin|bins)?(?:\s+(\d+(?:\.\d+)?)\s*(%|b|bin|bins)?)?$/);
  if (!m) return null;
  const isBin = m[2] && m[2].startsWith("b");
  const up = Number(m[3] ?? 0);
  if (isBin) {
    const v = parseBins(`${Math.round(Number(m[1]))} ${Math.round(up)}`);
    return v && Number.isInteger(Number(m[1])) ? { type: "bin", bins: v.below, up: v.up } : null;
  }
  const v = parsePct(`${m[1]} ${up}`);
  return v ? { type: "pct", pct: v.down, up: v.up } : null;
}

async function onPanelRange(msg, arg) {
  const s = getSession();
  if (!s.data.pool) return expired();
  if (arg === "c") {
    return askCustom("✏️ Ketik range di bawah harga:\n• Persen: -70%\n• Bin: -40b\nMau tambah di atas harga: -70% +5 / -40b +5", (t) => {
      const v = parseRange(t);
      return v == null ? null : () => { s.data.range = v; };
    });
  }
  const r = loadSettings().rangePresets[Number(arg)];
  if (r) s.data.range = { type: "pct", pct: r.down, up: r.up ?? 0 };
  return showPanel(msg);
}

async function onPanelBins(msg, arg) {
  const s = getSession();
  if (!s.data.pool) return expired();
  if (arg === "c") {
    return askCustom("✏️ Ketik jumlah bin di bawah harga (mis. 40). Mau tambah bin di atas harga: `40 5`.", (t) => {
      const v = parseBins(t);
      return v == null ? null : () => { s.data.range = { type: "bin", bins: v.below, up: v.up }; };
    });
  }
  const b = loadSettings().binPresets[Number(arg)];
  if (b) s.data.range = { type: "bin", bins: b, up: 0 };
  return showPanel(msg);
}

async function onPanelPct(msg, arg) {
  const s = getSession();
  if (!s.data.pool) return expired();
  if (arg === "c") {
    return askCustom("✏️ Ketik range % di bawah harga (mis. 35). Mau tambah ke atas: `35 5`.", (t) => {
      const v = parsePct(t);
      return v == null ? null : () => { s.data.range = { type: "pct", pct: v.down, up: v.up }; };
    });
  }
  const r = loadSettings().rangePresets[Number(arg)];
  if (r) s.data.range = { type: "pct", pct: r.down, up: r.up ?? 0 };
  return showPanel(msg);
}

/** Map the panel range onto deployPosition params (same params the old flow sent). */
export function rangeParams(range) {
  if (range?.type === "bin") return { bins_below: range.bins, bins_above: range.up || 0, downside_pct: undefined, upside_pct: undefined };
  return { bins_below: undefined, bins_above: undefined, downside_pct: range.pct, upside_pct: range.up ?? 0 };
}

async function onPanelOk(msg) {
  const s = getSession();
  if (!s.data.pool || !s.data.range) return expired();
  Object.assign(s.data, rangeParams(s.data.range));
  return confirmScreen(msg.messageId);
}

async function confirmScreen(messageId) {
  const s = getSession();
  const d = s.data;
  s.step = "dep_confirm";
  const pro = d.pool.kind === "pro";
  const [ab, bal] = await Promise.all([
    pro ? getActiveColumnPro({ pool_address: d.pool.pool, withPrice: true }) : getActiveBin({ pool_address: d.pool.pool }),
    getWalletBalances({}),
  ]);
  d.active_price = ab.price ?? null;
  // Pro opens a position NFT + tick arrays (~0.02 SOL rent on the fork test, refunded on exit).
  const need = d.amount_sol + config.management.gasReserve + (pro ? 0.03 : 0);
  const enough = bal.sol >= need;
  const upIgnored = pro && Number(d.range?.up) > 0;
  const rangeLine = `Range: ${rangeText(pro ? { ...d.range, up: 0 } : d.range, stepBps(d.pool))} (di bawah harga)`;
  const lines = [
    "⚠️ KONFIRMASI DEPLOY",
    `Pool: ${d.pool.name}${pro ? " · DLMM Pro" : ""} (${shortAddr(d.pool.pool)})`,
    `Strategi: ${strategyLabel(d.strategy)}`,
    `Amount: ${d.amount_sol} SOL (single-sided)`,
    rangeLine,
    upIgnored ? "ℹ️ DLMM Pro: bin di atas harga tidak dipakai (SOL cuma di bawah harga)." : null,
    pro
      ? `Harga aktif: ${fmtNum(ab.price, 10)} SOL (tick ${ab.tick})`
      : `Harga aktif: ${fmtNum(ab.price, 10)} SOL (bin ${ab.binId})`,
    `Saldo SOL: ${fmtNum(bal.sol)} — butuh ~${fmtNum(need)} (termasuk gas reserve${pro ? " + rent posisi Pro" : ""})`,
    `🕒 Update ${wibTime()} WIB · range dihitung ulang dari harga live saat Deploy`,
  ].filter(Boolean);
  if (!enough) lines.push("❌ SALDO TIDAK CUKUP — kurangi amount atau batalkan.");
  const refresh = { text: "🔄 Refresh harga", callback_data: "dep:rf" };
  const rows = enough
    ? [[{ text: "✅ Deploy", callback_data: "dep:go" }, refresh], [{ text: "✏️ Ubah", callback_data: "dep:edit" }, { text: "❌ Batal", callback_data: "cancel" }]]
    : [[refresh, { text: "✏️ Ubah", callback_data: "dep:edit" }], [{ text: "❌ Batal", callback_data: "cancel" }]];
  const text = lines.join("\n");
  if (messageId) return editMessageWithButtons(text, messageId, rows);
  return sendMessageWithButtons(text, rows);
}

async function onConfirm(msg, _arg, mainMenu) {
  const s = getSession();
  const d = s.data;
  if (s.step !== "dep_confirm" || !d.pool) return sendMessage("Sesi kadaluarsa — mulai lagi dari /menu.");
  s.step = "dep_sending";
  // Other taps keep working while the tx is in flight; reset only if this deploy still owns
  // the session (bos may have opened another flow meanwhile).
  const resetSession = () => { if (getSession().data === d) resetSessionNow(); };
  await editMessageWithButtons("⏳ Mengirim transaksi deploy…", msg.messageId, []);
  const pro = d.pool.kind === "pro";
  const res = pro
    ? await deployPositionPro({
      pool_address: d.pool.pool,
      strategy: d.strategy,
      amount_sol: d.amount_sol,
      bins_below: d.bins_below,
      downside_pct: d.downside_pct,
      pool_name: d.pool.name,
    })
    : await deployPosition({
      pool_address: d.pool.pool,
      strategy: d.strategy,
      amount_sol: d.amount_sol,
      bins_below: d.bins_below,
      bins_above: d.bins_above,
      downside_pct: d.downside_pct,
      upside_pct: d.upside_pct,
      pool_name: d.pool.name,
    });
  if (res.dry_run) {
    resetSession();
    await sendMessage("🧪 DRY RUN — deploy tidak dikirim.");
    return mainMenu();
  }
  if (!res.success) {
    resetSession();
    const extra = res.partial ? "\n⚠️ Posisi mungkin sudah terbuka. Cek 📊 Positions dulu sebelum deploy ulang (Exit kalau isinya tidak sesuai)." : "";
    await sendMessage(`❌ Deploy gagal: ${res.error}${extra}`);
    return mainMenu();
  }
  addPosition({
    position: res.position,
    pool: res.pool,
    pool_name: res.pool_name || d.pool.name,
    kind: pro ? "pro" : "dlmm",
    strategy: d.strategy,
    amount_sol: d.amount_sol,
    min_bin: res.bin_range.min,
    max_bin: res.bin_range.max,
    opened_at: new Date().toISOString(),
    alerted: false,
  });
  resetSession();
  await sendHtmlWithButtons([
    "✅ <b>DEPLOY SUKSES</b>",
    `Pool: ${esc(res.pool_name || d.pool.name)}${pro ? " · DLMM Pro" : ""}`,
    `Posisi: <code>${res.position}</code>`,
    pro
      ? `Ticks: ${res.ticks[0]} → ${res.ticks[1]} · ${res.ranges} range · ≈ -${fmtNum(res.downside_pct, 1)}%`
      : `Bins: ${res.bin_range.min} → ${res.bin_range.max} (aktif ${res.bin_range.active})`,
    `Harga: ${fmtNum(res.price_range.min, 10)} → ${fmtNum(res.price_range.max, 10)}`,
    txLine(res.txs),
  ].filter(Boolean).join("\n"), [[{ text: "📊 Lihat posisi", callback_data: `pos:r:${res.position}` }, { text: "📊 Positions", callback_data: "pos" }]]);
  return mainMenu();
}

// Paste CA/mint di chat mana pun (di luar flow) -> langsung mulai pilih pool.
export function looksLikeMint(text) {
  return BASE58_RE.test(text.trim());
}

export async function handleMintPaste(text) {
  const s = getSession();
  s.step = "dep_mint";
  s.data = {};
  return onMintInput(text);
}

export function registerDeployFlow({ commandHandlers, callbackHandlers, mainMenu }) {
  commandHandlers["/deploy"] = () => askMint(null);
  callbackHandlers.push(
    { prefix: "dep", fn: (msg) => askMint(msg) },
    { prefix: "dep:pool", fn: onPool },
    { prefix: "dep:back", fn: onPoolBack },
    { prefix: "dep:nop", fn: () => ({ toast: "" }), answersCallback: true },
    { prefix: "dep:st", fn: onPanelStrategy },
    { prefix: "dep:am", fn: onPanelAmount },
    { prefix: "dep:rg", fn: onPanelRange },
    { prefix: "dep:bn", fn: onPanelBins },
    { prefix: "dep:pc", fn: onPanelPct },
    { prefix: "dep:ok", fn: onPanelOk },
    { prefix: "dep:edit", fn: (msg) => (getSession().data.pool ? showPanel(msg) : expired()) },
    { prefix: "dep:ps", fn: onPreset },
    {
      prefix: "dep:rf",
      fn: (msg) => {
        const s = getSession();
        if (!s.data.pool || s.step !== "dep_confirm") return expired();
        return confirmScreen(msg.messageId);
      },
    },
    { prefix: "dep:go", fn: (msg, arg) => onConfirm(msg, arg, mainMenu) },
  );
}
