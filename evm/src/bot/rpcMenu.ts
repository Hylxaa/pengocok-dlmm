// 🌐 RPC menu for EVM, same flow as the Solana bot: list, ➕ Add, 🩺 Test, 🗑️ Delete.
// Alchemy RPCs are grouped per KEY (one key covers every chain), so a limited key shows up
// as one row with its status on each chain and can be deleted in one tap.
import { InlineKeyboard, type Bot, type Context } from 'grammy';
import { SUPPORTED_CHAIN_IDS, type SupportedChainId } from '../config.js';
import {
  addRpcInput,
  alchemyKeyOf,
  backupUrls,
  markHealthy,
  maskRpc,
  MAX_RPCS_PER_CHAIN,
  probeRpc,
  removeAlchemyKey,
  removeUrl,
  rotationEntries,
  rpcStats,
  urlId,
} from '../chain/rpcPool.js';
import { getSession } from './session.js';
import { requireAuth } from './auth.js';

const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
const SHORT: Record<SupportedChainId, string> = { 4663: 'Robinhood', 8453: 'Base', 56: 'BSC', 1: 'ETH' };
const TINY: Record<SupportedChainId, string> = { 4663: 'RH', 8453: 'Base', 56: 'BSC', 1: 'ETH' };
type Health = Record<string, { ok: boolean; ms: number; error?: string }>;

type KeyGroup = { keyId: string; tail: string; urls: Map<SupportedChainId, { url: string; env: boolean }> };

/** Alchemy keys in rotation, grouped; plus the non-Alchemy rotation RPCs per chain. */
function collect(): { keys: KeyGroup[]; others: { chainId: SupportedChainId; url: string; env: boolean }[] } {
  const keys = new Map<string, KeyGroup>();
  const others: { chainId: SupportedChainId; url: string; env: boolean }[] = [];
  for (const chainId of SUPPORTED_CHAIN_IDS) {
    for (const e of rotationEntries(chainId)) {
      const k = alchemyKeyOf(e.url);
      if (!k) {
        others.push({ chainId, url: e.url, env: e.source === 'env' });
        continue;
      }
      const keyId = urlId(k);
      let g = keys.get(keyId);
      if (!g) keys.set(keyId, (g = { keyId, tail: k.slice(-4), urls: new Map() }));
      g.urls.set(chainId, { url: e.url, env: e.source === 'env' });
    }
  }
  return { keys: [...keys.values()], others };
}

function shortErr(e: string | null | undefined): string {
  if (!e) return 'error';
  const m = e.match(/HTTP (\d{3})/);
  if (m) return m[1] === '429' ? 'limit' : m[1]!;
  if (/capacity|limit/i.test(e)) return 'limit';
  return e.slice(0, 14);
}

function status(url: string, health: Health | null, now: number): string {
  const h = health?.[url];
  if (h) return h.ok ? `🟢${h.ms}ms` : `🔴${esc(shortErr(h.error))}`;
  const s = rpcStats(url);
  if (s.cooldownUntil > now) return `⏸️${esc(shortErr(s.lastError))}`;
  if (s.fail && !s.ok) return `🔴${esc(shortErr(s.lastError))}`;
  return s.lastMs != null ? `🟢${s.lastMs}ms` : '🟢';
}

export function rpcMenuText(health: Health | null = null, now = Date.now()): string {
  const { keys, others } = collect();
  const out = ['🌐 <b>RPC EVM</b> · 🔄 rolling + 🛟 backup public'];
  if (keys.length) {
    out.push('', '<b>Alchemy</b>');
    keys.forEach((g, i) => {
      const env = [...g.urls.values()].some((u) => u.env) ? ' <i>(.env)</i>' : '';
      out.push(`<b>${i + 1}.</b> <code>••••${esc(g.tail)}</code>${env}`);
      const cells = SUPPORTED_CHAIN_IDS.map((id) => {
        const u = g.urls.get(id);
        return `${TINY[id]} ${u ? status(u.url, health, now) : '—'}`;
      });
      out.push(`    ${cells.join(' · ')}`);
    });
  }
  if (others.length) {
    out.push('', '<b>RPC lain</b>');
    others.forEach((o, i) => {
      out.push(
        `<b>${i + 1}.</b> ${SHORT[o.chainId]} <code>${esc(maskRpc(o.url))}</code>${o.env ? ' <i>(.env)</i>' : ''} · ${status(o.url, health, now)}`,
      );
    });
  }
  if (process.env.PULSE_SHARED_RPC === '1') out.push('', '🔗 <i>RPC dari admin ikut dipakai.</i>');
  if (!keys.length && !others.length) out.push('', '<i>Belum ada RPC pribadi, semua chain pakai public.</i>');
  out.push('', '<b>🛟 Backup public</b>');
  for (const id of SUPPORTED_CHAIN_IDS) {
    out.push(`${SHORT[id]}: ${backupUrls(id).map((u) => esc(new URL(u).host)).join(', ')}`);
  }
  out.push(
    '',
    '🔄 RPC pribadi dipakai bergiliran, yang limit dilewati 30 detik',
    '🛟 Semua pribadi limit, otomatis pakai public',
    `➕ Add: URL RPC atau API key Alchemy (max ${MAX_RPCS_PER_CHAIN} per chain)`,
    '🗑️ Hapus: buang key yang limit',
  );
  return out.join('\n');
}

export function rpcMenuKeyboard(): InlineKeyboard {
  const { keys, others } = collect();
  const kb = new InlineKeyboard().text('➕ Add RPC', 'ervpc:add').text('🩺 Test', 'ervpc:test').row();
  if (keys.length || others.length) kb.text('🗑️ Hapus RPC', 'ervpc:rml').row();
  kb.text('⬅️ Menu', 'evm:menu');
  return kb;
}

async function show(ctx: Context, edit: boolean, health: Health | null = null): Promise<void> {
  const opts = { parse_mode: 'HTML' as const, reply_markup: rpcMenuKeyboard(), link_preview_options: { is_disabled: true } };
  if (edit && ctx.callbackQuery) {
    try {
      await ctx.editMessageText(rpcMenuText(health), opts);
      return;
    } catch (e) {
      if (e instanceof Error && /not modified/i.test(e.message)) return;
    }
  }
  await ctx.reply(rpcMenuText(health), opts);
}

export const showRpcMenu = show;

async function testAll(): Promise<Health> {
  const urls = [...new Set(SUPPORTED_CHAIN_IDS.flatMap((id) => rotationEntries(id).map((e) => e.url)))];
  const health: Health = {};
  await Promise.all(
    urls.map(async (u) => {
      const h = await probeRpc(u);
      if (h.ok) markHealthy(u);
      health[u] = { ok: h.ok, ms: h.ms, error: h.error };
    }),
  );
  return health;
}

/** Text from the ➕ Add prompt. True = consumed. */
export async function handleRpcInput(ctx: Context, text: string): Promise<boolean> {
  const s = getSession(ctx.from!.id);
  if (s.step !== 'await_evm_rpc') return false;
  s.step = 'idle';
  // The URL / key is a secret: remove it and the prompt from the chat first.
  try { await ctx.deleteMessage(); } catch { /* ignore */ }
  if (s.rpcPromptId && ctx.chat) {
    try { await ctx.api.deleteMessage(ctx.chat.id, s.rpcPromptId); } catch { /* ignore */ }
    s.rpcPromptId = undefined;
  }
  try {
    const res = await addRpcInput(text);
    const lines = res.map((r) => {
      const name = r.chainId ? SHORT[r.chainId] ?? `chain ${r.chainId}` : '?';
      if (r.status === 'added') return `✅ ${name} · ${maskRpc(r.url)} (${r.ms}ms)`;
      if (r.status === 'exists') return `ℹ️ ${name} · sudah ada`;
      if (r.status === 'full') return `⚠️ ${name} · penuh (${MAX_RPCS_PER_CHAIN})`;
      return `❌ ${name} · ${r.error ?? 'gagal'}`;
    });
    await ctx.reply(lines.join('\n') || 'Gak ada yang ditambah.');
  } catch (e) {
    await ctx.reply(`❌ ${e instanceof Error ? e.message : String(e)}`);
  }
  await show(ctx, false);
  return true;
}

/** Delete list: one button per Alchemy key (all chains at once), one per other RPC. */
async function showDeleteList(ctx: Context, health: Health | null): Promise<void> {
  const { keys, others } = collect();
  const now = Date.now();
  const kb = new InlineKeyboard();
  keys.forEach((g, i) => {
    const bad = [...g.urls.values()].filter((u) => !status(u.url, health, now).startsWith('🟢')).length;
    const tag = bad === g.urls.size ? ' 🔴 limit semua' : bad ? ` ⚠️ ${bad} chain limit` : ' 🟢';
    kb.text(`🗑️ Alchemy ${i + 1} ••••${g.tail}${tag}`, `ervpc:dk:${g.keyId}`).row();
  });
  for (const o of others) {
    kb.text(
      `🗑️ ${TINY[o.chainId]} ${maskRpc(o.url).split('/')[0]} ${status(o.url, health, now).slice(0, 2)}`,
      `ervpc:du:${o.chainId}:${urlId(o.url)}`,
    ).row();
  }
  kb.text('⬅️ Kembali', 'evm:rpc');
  const text =
    '🗑️ <b>Hapus RPC</b>\nStatus baru dicek barusan. Hapus satu key Alchemy = hilang dari semua chain.\n' +
    'RPC dari .env cuma disembunyiin dari rotasi (file .env gak diubah), bisa dipasang lagi lewat ➕ Add.';
  try {
    await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: kb });
  } catch {
    await ctx.reply(text, { parse_mode: 'HTML', reply_markup: kb });
  }
}

export function registerRpcMenu(bot: Bot): void {
  bot.command('rpc', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await show(ctx, false);
  });
  bot.callbackQuery('evm:rpc', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    getSession(ctx.from!.id).step = 'idle';
    await ctx.answerCallbackQuery();
    await show(ctx, true);
  });
  bot.callbackQuery('ervpc:add', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    s.step = 'await_evm_rpc';
    await ctx.answerCallbackQuery();
    const m = await ctx.reply(
      '➕ Kirim URL RPC EVM (https://...) atau API key Alchemy.\nChain dicek otomatis. Pesannya langsung dihapus setelah diterima.',
      { reply_markup: new InlineKeyboard().text('❌ Batal', 'evm:rpc') },
    );
    s.rpcPromptId = m.message_id;
  });
  bot.callbackQuery('ervpc:test', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery({ text: 'Testing…' });
    await show(ctx, true, await testAll());
  });
  bot.callbackQuery('ervpc:rml', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery({ text: 'Cek status…' });
    await showDeleteList(ctx, await testAll());
  });
  bot.callbackQuery(/^ervpc:dk:([0-9a-f]{10})$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const n = removeAlchemyKey(ctx.match![1]!);
    await ctx.answerCallbackQuery({ text: n ? `Dihapus dari ${n} chain ✓` : 'Gak ketemu', show_alert: n > 0 });
    await show(ctx, true);
  });
  bot.callbackQuery(/^ervpc:du:(\d+):([0-9a-f]{10})$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const chainId = Number(ctx.match![1]) as SupportedChainId;
    const ok = (SUPPORTED_CHAIN_IDS as readonly number[]).includes(chainId) && removeUrl(chainId, ctx.match![2]!);
    await ctx.answerCallbackQuery({ text: ok ? 'Dihapus ✓' : 'Gak ketemu' });
    await show(ctx, true);
  });
}
