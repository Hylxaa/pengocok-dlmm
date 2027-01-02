# Pulse LP: multi-user (per-ID isolation + locked-down access)

Date: 2027-01-01 · Status: draft for review

## Goal

One Pulse LP bot used by several people, each from their own Telegram DM. The admin adds
Telegram IDs from a menu; an added ID can use the bot immediately with its own wallets, RPCs,
positions and settings. No user can see or touch another user's data, and anyone not on the
list gets no reaction at all.

## Decisions (approved)

- Private DM only. Groups are ignored.
- Approach 1: one bot, data folder per Telegram ID, request context bound to the sender.
  Existing engine code is reused, not rewritten function by function.
- Admin = the ID in `TELEGRAM_CHAT_ID` (the current owner). Only the admin sees 👥 Access.
- A new user must add their own RPC before any on-chain action; nobody falls back to the
  admin's RPC.

## 1. Access

- 👥 Access (admin only): Add ID, List, Remove.
- Allow-list file `STORE_DIR/access.json` (0600): `{ admin, users: [{ id, label, addedAt }] }`.
- Add: numeric Telegram user ID only (regex `^[1-9][0-9]{4,14}$`), no usernames.
- Remove: access stops at once, that user's auto flip / close watch / TP-SL / alerts stop.
  The data folder is kept (re-adding restores it), never deleted by the bot.

## 2. Data per ID

- `STORE_DIR/users/<telegramId>/` (dir 0700) holds what is global today: `wallets.json`,
  `rpcs.json`, `settings.json`, `positions.*.json`, `history.*.json`, `auto-flip.json`,
  `close-watch.json`, `strategy-cache.json`, `hub-mode.json`, and `evm-data/`.
- Migration (one time, on first start of the new version): the admin's current files move
  into `users/<admin>/`. Backup first. Bot behaviour for the admin is unchanged.
- Shared, non-user state stays global: Telegram offset, price / pool caches (read-only
  public data, no wallet info).

## 3. Isolation model

- Every inbound update is resolved to `userId = message.from.id` (callback: `callback.from.id`).
  Chat must be `private` and `chat.id === from.id`.
- The update is processed inside an `AsyncLocalStorage` context `{ userId, dir }`. Every
  store path, wallet, RPC connection, session and outbound send reads the context.
- Fail closed: store/wallet/RPC/send code called with no context throws
  `NoUserContext`. There is no default folder, so a missed path can never land in
  someone else's data.
- Sessions (menu step, drafts, pending prompts) are a `Map<userId, session>`.
- Callback data is never trusted for ownership: a position/wallet address in a button is
  looked up only inside the caller's own folder ("not found" otherwise).
- Outbound messages go to the context's userId only. Background jobs (auto flip, close watch,
  out-of-range alerts, EVM TP-SL / liquidity refresh) loop over active users and run each one
  inside its own context, so notifications reach only the owner.
- The admin has no "view user" feature. Access management only.

## 4. Lock-down (no reaction to outsiders, nothing odd accepted)

- Not on the allow-list, group/channel, forwarded bot, or `from.is_bot`: drop silently.
  No reply, no "unauthorized", no callback answer, no log of message text (only a counter +
  user ID, rate-limited). The EVM `⛔ Unauthorized` reply is removed.
- Only known commands and known callback prefixes are handled; anything else is dropped
  silently, even from allowed users.
- Text input is accepted only when the user's session is waiting for it, and validated by
  type: base58 address / 0x address / number / URL (`https://` only, no credentials in
  userinfo, length cap). Oversized messages (> 1 KB) are dropped.
- Private key import: message is deleted right after reading, key never logged or echoed.
- Per-user rate limit (e.g. 30 updates / 10 s); over the limit updates are dropped.
- User-supplied RPC URLs: https only, public hosts only (reject localhost, private/link-local
  IP ranges and the VPS's own IPs) so an RPC field cannot be used to probe the VPS.
- No shell / eval paths reachable from input. The two existing `execFile` uses (card render,
  gmgn-cli) keep argument arrays, never strings, and never take raw user text.
- systemd unit already: own user `pulse-lp`, `ProtectSystem=strict`, `ProtectHome`,
  `NoNewPrivileges`, `PrivateTmp`, `MemoryMax=1G`. Add: `RestrictAddressFamilies=AF_INET
  AF_INET6 AF_UNIX`, `SystemCallFilter=@system-service`, `CapabilityBoundingSet=` (empty),
  `LockPersonality=yes`, `RestrictNamespaces=yes`, `ProtectProc=invisible`.

## 5. Tests before live

- Two fake users A and B (Telegram stubbed, data in scratch):
  - B cannot list / open / exit / claim A's positions; A's address in a B callback = not found.
  - B's balance / wallets / RPC menus show only B's data.
  - Notifications from background jobs reach only the owner.
  - Store / wallet / RPC call without context throws; no file is created outside `users/<id>/`.
- Outsider ID, group chat, unknown command, oversized text, bad RPC URL (localhost, 10.x,
  169.254.x, own IP): no reply, no state change.
- Admin migration: admin positions, wallets, RPCs, auto flip unchanged after restart.
- Existing Solana + EVM test suites stay green.

## Out of scope

- Groups, per-user bot tokens, billing, admin viewing user data.
