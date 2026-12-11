# Roadmap

**English** · [한국어](roadmap.ko.md)

The three services (kongroo-dot, hkwallet, 등용문) each had their own copy of the same features. The shared parts moved into
this package in this order.

| Step | What | Status |
| --- | --- | --- |
| 1 | Webhook delivery, SSRF guard, retry decisions, Grok and Standard Webhooks signatures, providers, MCP events | Done (0.1) |
| 2 | OAuth 2.1 authorization server (`hkaimcp/oauth`), SQLite store, per-address rate limits (0.2.1), `offline_access` (0.3) | Done |
| 3 | Service template | Done |
| 4 | Notification engine (`hkaimcp/notify`) and MCP tools (`hkaimcp/mcp`), settings-screen features (0.4) | Done |
| 5 | 등용문: OAuth and notifications on hkaimcp 0.4, the same tool names | Done |
| 6 | hkwallet: OAuth rate limits ([PR #1](https://github.com/hkyo-lab/hkwallet/pull/1)), notification engine on `hkaimcp/notify` 0.6 ([PR #2](https://github.com/hkyo-lab/hkwallet/pull/2)) | Done |
| 7 | kongroo-dot: webhook delivery and signatures ([PR #55](https://github.com/hkyo-lab/kongroo-dot/pull/55)), OAuth server on hkaimcp 0.5 ([PR #56](https://github.com/hkyo-lab/kongroo-dot/pull/56)) | Done |
| 8 | Conformance check `hkaimcp check` (0.7) | Done |
| 9 | OAuth Client ID Metadata Documents (0.8), finding out how Meta Muse connects | Done |
| 10 | PostgreSQL stores (0.9), store contract tests, Meta Muse polling helpers (`onPoll`, `pollRequest`) | Done |
| 11 | Muse guidance and client ID metadata documents in all three services | Done |
| 12 | Unread activity per connection (0.10, 0.10.1) and saved events per connection (0.11): one app reading leaves the others' share, and Muse's `markRead: false` no longer repeats events. In hkwallet and 등용문 (kongroo-dot is per bot already) | Done |
| 13 | Several processes can deliver (`claimDue`), English docs, a stable public API (1.0, [STABILITY.md](../STABILITY.md)) | Done (1.0.0) |

Services in Python or any other language can check the same behaviour with `hkaimcp check`. The standard stack is in
[stack.md](stack.md).

## Notes from moving the services

- **hkwallet's notification engine** (0.6): scanning the ledger and the per-kind rules stay in the service; targets, the
  delivery queue, retries and subscriptions moved to the library. Id-only webhook bodies use `format`, kinds turned off use
  `accept`, duplicates `emit(…, { dedupe })`, the activity log `onDelivery`. The tables live in `notify.db`; the old tables
  were copied once (dedupe keys, read marks and queued deliveries included) and are dropped 14 days after the move.
- **kongroo-dot's OAuth** (0.5): `tokenFormats` keeps the existing `ko_`, `kr_`, `kc_` tokens, and an Oracle `OAuthStore`
  reads the clients and grants the MCP SDK router saved. Connected bots did not have to reconnect.

## Notes on providers

- **Grok Bot** runs on Cursor's agent platform, so its OAuth redirect returns to `cursor.com` (`detectClient`). A new key
  waits as a "pending replacement" and takes effect when a test webhook gets a 2xx; until then the old routine is used.
  Grok changes the key for the same URL first, so a 401 or 403 while a replacement is pending is not counted as a failure
  (`prepare_grok_webhook` in the template).
- **OpenAI dots**: a subscription must be renewed within 7 days. When the key changes, the old key also signs for 5
  minutes (`previousSecret`).
- **Meta Muse** (2026-12-11, confirmed by asking Muse): custom connectors use OAuth dynamic registration (not client ID
  metadata documents). Muse does not read MCP `instructions` and treats tool results as data, not instructions, so setup
  guidance has to be shown to the person, not the app: when the person asks Muse to "check `list_unread_activity` every 30
  minutes and tell me", Muse creates a recurring task (cron) that runs with the app closed and reports in chat and by push.
  There is no push from the service (no webhooks, no MCP events). A call that takes longer than 45 seconds fails. Muse asks
  the person before write tools, whatever `readOnlyHint` says. (hkwallet works this way.)
  A real connection (2026-12-11): Muse registers through DCR as `Muse` with redirects to `agent.meta.ai`. Its MCP calls come
  from Muse's sandbox with Python urllib's default User-Agent and were blocked by Cloudflare Browser Integrity Check (error
  1010); skipping that check for the MCP hosts fixed it.
