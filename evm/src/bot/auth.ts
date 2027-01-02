import type { Context } from 'grammy';
import { config } from '../config.js';

export function isAllowed(userId: number | undefined): boolean {
  if (userId == null) return false;
  return config.allowedUserIds.has(userId);
}

export async function requireAuth(ctx: Context): Promise<boolean> {
  const id = ctx.from?.id;
  // Outsiders get no reaction at all: no reply, no callback answer (nothing to probe).
  if (!isAllowed(id)) return false;
  return true;
}
