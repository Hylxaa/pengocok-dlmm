# Pulse LP multi-user: implementation plan

> Spec: docs/superpowers/specs/2027-01-01-multi-user-design.md (approved). This plan replaces the
> spec's "one process, AsyncLocalStorage" isolation with one worker process per user (bos
> approved after the code audit: the EVM side caches wallet / RPC / DB per process, so per-process
> isolation is the only safe way to reuse it unchanged). Max ~10 users.

**Goal:** several Telegram users share one bot, each with fully separate wallets, RPCs and data;
outsiders get no reaction.

**Architecture**
- `pulse-lp-gateway.service` (user `pulse-lp`): the ONLY process with the real bot token.
  Long-polls Telegram, drops everything from outsiders silently, runs the admin 👥 Access menu,
  and serves a Bot-API-compatible endpoint on a Unix socket for the workers.
- `pulse-lp-user@<telegramId>.service` (template, `DynamicUser=yes`): the existing Pulse LP bot,
  unchanged logic, single-user as today (`TELEGRAM_CHAT_ID=<id>`). Its own OS UID, its own
  `StateDirectory`, no access to other users' files even through a child process.
- Worker ↔ gateway: HTTP over `/run/pulse-lp-gw/gw.sock`. The worker's "bot token" is a random
  per-worker key (systemd `LoadCredential`), never the real token. The gateway maps key → user id,
  serves that user's queued updates on `getUpdates`, and proxies only an allow-list of Bot API
  methods with `chat_id` forced to the owner (callback / file ids checked against what the gateway
  delivered to that user).
- Network: workers `IPAddressDeny` localhost / private / link-local / the VPS IPs (DNS stub
  allowed), so a user-supplied RPC URL can never reach services on the VPS. RPC inputs are also
  validated to public https hosts.
- Admin = `TELEGRAM_CHAT_ID` of the gateway env. Admin's worker gets the admin's existing data
  (migrated) and keeps the admin-only env file (RPC keys). Other users get no shared keys.

**Tasks**
1. `telegram.js`: API root + Unix-socket transport from env (`TELEGRAM_API_SOCKET`), default
   unchanged. Test: requests go to the socket, default still api.telegram.org.
2. EVM `embedded.ts` / `bot.ts`: grammY client over the same socket when set.
3. `gateway/` (new): inbound filter (pure), outbound authorizer (pure), per-user queues, Unix
   socket server, Telegram poller, access store (`access.json`), admin `/access` menu, worker
   control via `systemctl` (execFile, arg array) + polkit rule scoped to
   `pulse-lp-user@<digits>.service`.
4. RPC input guard (Solana `rpcs.js`, EVM `rpcPool.ts`): https, public host only.
5. Remove the EVM `⛔ Unauthorized` reply (drop silently).
6. systemd units + polkit rule + migration script (backup, admin data → admin worker dir).
7. Tests: gateway unit tests; two-worker isolation test (UID / file / network / Telegram proxy);
   existing suites green.
8. Cutover: stop `pulse-lp`, migrate, start gateway + admin worker, verify admin positions,
   wallets, RPCs, auto flip unchanged. Rollback = start old `pulse-lp.service` from backup.
