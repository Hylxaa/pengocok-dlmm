import { Bot, InlineKeyboard } from 'grammy';
import { isSupportedChainId, parseDexCode } from '../config.js';
import { formatPositionLine, getPosition } from '../chain/positions.js';
import { requireAuth } from './auth.js';
import { LiveRangeSessions } from './liveRangeSessions.js';

const sessions = new LiveRangeSessions({
  intervalMs: 10_000,
  durationMs: 5 * 60_000,
  setTimeout,
  clearTimeout,
  onError: (error) => console.warn('[live-range] stopped', error),
});

function positionsKeyboard(): InlineKeyboard {
  return new InlineKeyboard().text('← Positions', 'list:refresh');
}

export function stopLiveRangeSession(chatId: number): boolean {
  return sessions.stop(chatId);
}

export function stopLiveRangeSessions(): void {
  sessions.stopAll();
}

export function registerLiveRangeHandlers(
  bot: Bot,
  stopLiveListSession: (chatId: number) => Promise<void>,
): void {
  bot.callbackQuery(/^live:(\d+):(v3|v4):(uni|pcs):(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx)) || !ctx.chat) return;
    await stopLiveListSession(ctx.chat.id);
    const chainId = Number(ctx.match[1]);
    const protocol = ctx.match[2];
    const dex = parseDexCode(ctx.match[3]);
    const tokenIdText = ctx.match[4];
    if (!isSupportedChainId(chainId) || (protocol !== 'v3' && protocol !== 'v4') || !tokenIdText) {
      await ctx.answerCallbackQuery({ text: 'Invalid live chart request' });
      return;
    }
    const tokenId = BigInt(tokenIdText);
    const chatId = ctx.chat.id;
    const messageId = ctx.callbackQuery.message?.message_id;
    if (messageId == null) {
      await ctx.answerCallbackQuery({ text: 'Live chart unavailable here.' });
      return;
    }

    await ctx.answerCallbackQuery({ text: 'Live chart started · 10s updates' });
    await sessions.start(
      chatId,
      async (signal) => {
        let position;
        try {
          position =
            protocol === 'v4'
              ? await (await import('../chain/v4.js')).getV4Position(chainId, tokenId)
              : await getPosition(chainId, tokenId, dex);
        } catch (error) {
          if (signal.aborted) return;
          sessions.stop(chatId);
          const reason = error instanceof Error ? error.message : String(error);
          console.warn('[live-range] refresh failed', reason);
          await ctx.api.editMessageText(chatId, messageId, 'Live chart stopped · RPC refresh failed.', {
            reply_markup: positionsKeyboard(),
          });
          return;
        }

        if (signal.aborted) return;
        if (!position) {
          sessions.stop(chatId);
          await ctx.api.editMessageText(
            chatId,
            messageId,
            `Live chart stopped · #${tokenId} is closed or no longer active.`,
            { reply_markup: positionsKeyboard() },
          );
          return;
        }

        const line = await formatPositionLine(position);
        if (signal.aborted) return;
        const updated = new Date().toLocaleTimeString('en-US', { hour12: false });
        await ctx.api.editMessageText(
          chatId,
          messageId,
          `📡 LIVE · updates every 10s · max 5m\nupdated ${updated}\n\n${line}`,
          {
            reply_markup: new InlineKeyboard()
              .text('⏹ Stop', 'live:stop')
              .text('← Positions', 'list:refresh'),
            link_preview_options: { is_disabled: true },
          },
        );
      },
      async () => {
        await ctx.api.editMessageText(
          chatId,
          messageId,
          `Live chart expired after 5 minutes · #${tokenId}`,
          { reply_markup: positionsKeyboard() },
        );
      },
    );
  });

  bot.callbackQuery('live:stop', async (ctx) => {
    if (!(await requireAuth(ctx)) || !ctx.chat) return;
    const stopped = sessions.stop(ctx.chat.id);
    await ctx.answerCallbackQuery({ text: stopped ? 'Live chart stopped' : 'No live chart running' });
    await ctx.editMessageText('Live chart stopped.', { reply_markup: positionsKeyboard() });
  });
}
