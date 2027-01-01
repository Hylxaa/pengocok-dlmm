// Pulse LP: callback prefixing for the EVM engine (runs in-process, see embedded.ts).
// The Solana side (telegram.js) owns getUpdates and hands EVM updates to this engine, which
// answers with the same bot token.
// Callback data of EVM buttons carry the "e:" prefix so the hub can tell them apart from the
// Solana buttons (both bots use set:, wal:, pos:, flip:). The prefix is added on the way out
// and stripped on the way in, so no handler in bot.ts changes.
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { Bot } from 'grammy';
import type { Update } from 'grammy/types';

export const EVM_PREFIX = 'e:';
/** Buttons the hub (Solana side) handles itself: never prefixed. */
const HUB_OWNED = /^hub(:|$)/;
const MAX_CALLBACK_BYTES = 64;

type Button = { callback_data?: string; [k: string]: unknown };
type Markup = { inline_keyboard?: Button[][]; keyboard?: unknown; [k: string]: unknown };

export function prefixCallback(data: string): string {
  if (HUB_OWNED.test(data) || data.startsWith(EVM_PREFIX)) return data;
  const out = EVM_PREFIX + data;
  if (Buffer.byteLength(out) > MAX_CALLBACK_BYTES) {
    throw new Error(`callback_data too long for hub prefix: ${data}`);
  }
  return out;
}

/** Copy of a reply_markup with every callback button prefixed. Reply keyboards are dropped:
 *  the hub keeps its own 🏠 Home / 📊 Positions keyboard under the chat input. */
export function prefixMarkup(markup: unknown): unknown {
  if (!markup || typeof markup !== 'object') return markup;
  const m = markup as Markup;
  if (m.keyboard) return undefined;
  if (!Array.isArray(m.inline_keyboard)) return markup;
  return {
    inline_keyboard: m.inline_keyboard.map((row) =>
      row.map((b) =>
        typeof b.callback_data === 'string' ? { ...b, callback_data: prefixCallback(b.callback_data) } : b,
      ),
    ),
  };
}

/** Incoming side: drop the prefix so the existing callbackQuery(...) patterns match. */
export function unprefixUpdate(update: Update): Update {
  const cb = update.callback_query;
  if (!cb?.data?.startsWith(EVM_PREFIX)) return update;
  return { ...update, callback_query: { ...cb, data: cb.data.slice(EVM_PREFIX.length) } };
}

export function installHubTransformer(bot: Bot): void {
  bot.api.config.use((prev, method, payload, signal) => {
    const p = payload as { reply_markup?: unknown } | undefined;
    if (p && p.reply_markup !== undefined) {
      const next = { ...p, reply_markup: prefixMarkup(p.reply_markup) };
      if (next.reply_markup === undefined) delete (next as { reply_markup?: unknown }).reply_markup;
      return prev(method, next as typeof payload, signal);
    }
    return prev(method, payload, signal);
  });
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Local endpoint the hub forwards updates to. Updates run one at a time in arrival order,
 *  like grammY long polling did. */
export function startHubServer(bot: Bot, port: number, secret: string): http.Server {
  let lane: Promise<unknown> = Promise.resolve();
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/update') {
      res.writeHead(404).end();
      return;
    }
    if (!sameSecret(String(req.headers['x-hub-secret'] ?? ''), secret)) {
      res.writeHead(403).end();
      return;
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => {
      body += c;
      if (body.length > 1_000_000) req.destroy();
    });
    req.on('end', () => {
      let update: Update;
      try {
        update = unprefixUpdate(JSON.parse(body) as Update);
      } catch {
        res.writeHead(400).end();
        return;
      }
      res.writeHead(202).end();
      lane = lane
        .then(() => bot.handleUpdate(update))
        .catch((e) => console.error('[hub] handler error', e?.error ?? e));
    });
  });
  server.listen(port, '127.0.0.1', () => console.log(`Hub mode: listening on 127.0.0.1:${port}`));
  return server;
}
