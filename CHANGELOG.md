# Changelog

## 1.2.0

- New `extraResources` option of `createOAuthServer`: several MCP endpoints on one origin (one per tenant or connected site,
  e.g. `/kongroo/mcp`) behind one sign-in. Each has its own resource metadata, and a token works only for the endpoint it was
  approved for: pass the endpoint to `authenticate`, `unauthorized` and `insufficientScope`.
- `PendingView`, `GrantView` and `AccessInfo` have `resource`, the endpoint a connection is for.

Nothing changes without the option.

## 1.1.0

MCP events became an official extension ([SEP-3415](https://github.com/modelcontextprotocol/ext-events), final
2026-11-19, beta). ChatGPT still documents the earlier draft, and the two disagree in places, so hkaimcp now speaks both:
the final version to clients that declare `io.modelcontextprotocol/events` in their per-request capabilities, the draft to
everyone else.

- **Fixed:** without a `format` option, subscribers got the bare payload, whose top-level `type` marks a control message in
  both versions, so clients could drop the event. They now get `{ eventId, name, timestamp, data, cursor }` with the payload
  as `data`. Other webhooks (Grok, Paseo, Bearer, Discord, owner-managed) are unchanged.
- **Fixed:** `events/unsubscribe` with only `delivery.url` (the final version) was refused.
- **Fixed:** `arguments` of `events/subscribe` were ignored. They are now part of the subscription's identity and kept in
  `target.meta.arguments` for `accept`; an event without an `inputSchema` refuses them. Existing subscriptions keep their ids.
- Final version: error codes `-32027` (callback) and `-32023` (unknown event), `resultType`, a `webhook-id` per message.
  Draft: `-32015`, and `webhook-id` equal to the event id, as before.
- Both `capabilities.events` and `capabilities.extensions` are declared.
- New exports in `hkaimcp/events`: `EVENTS_EXTENSION`, `EVENTS_ERROR`, `usesFinalEvents`, `eventOccurrence`.

Not supported yet: the `poll` and `push` delivery modes, replay from a cursor, `gap` and `terminated` messages.
## 1.0.0

The public API is now stable: [STABILITY.md](STABILITY.md) lists what semantic versioning covers (the library API, store
interfaces, stored data, what agents see over OAuth, MCP and webhooks, and `hkaimcp check`). Nothing breaks from 0.11.

- Several processes can deliver notifications: `NotifyStore.claimDue` (optional) hands out due deliveries one at a time
  under a lease, so each is sent by one process; `deliverDue` uses it when the store has it. The memory, SQLite
  (`UPDATE … RETURNING`, also across processes sharing a file) and PostgreSQL (`FOR UPDATE SKIP LOCKED`) stores have it.
  `leaseMs` (default 60 s): a delivery a process stopped on is sent again after it (at least once). Tested with two
  notifiers on one SQLite file and on PostgreSQL.
- `pollRequest(serviceName, { language: 'en' })` gives the sentence in English; Korean stays the default.
- Docs in English (README, library README, template README, docs/), with Korean versions in `*.ko.md`.

## 0.11.0

What each polling app receives is saved per connection (the same idea as `events` on webhook targets).

- `notifier.configureReader(owner, reader, { events, meta })`, `getReader`, `removeReader`: a reader's event names
  (null for all) and the service's own data (e.g. which auto-trading profiles). `unread({ reader })` applies the saved
  events on every call, together with the `types` of that call. Settings are not purged; `removeReader` also drops the place.
- MCP tool `set_unread_activity_events` (write): the connection chooses its own events.
- Stores: optional `getReader` / `saveReader` / `removeReader` (`ReaderSettings`); memory, SQLite (`notify_readers`) and
  PostgreSQL have them. Store contract test added.

## 0.10.1

- Per-connection unread compares times, not strings: a service that writes `createdAt` as `…+00:00` without
  milliseconds (hkwallet) next to library events (`…Z`) no longer skips events. Test sends no longer set a reader's place.

## 0.10.0

Unread activity per connection, for services with more than one polling app (first found on hkwallet with Meta Muse).

- `notifier.unread(owner, { reader })`: each reader (an MCP connection, e.g. `grant:<id>`) keeps its own place. It gets
  every event once, and another app reading no longer hides events from it. The place moves on every call, also with
  `markRead: false` (Meta Muse always sends that, so it kept getting the same events); `markRead` now only sets the
  owner-wide read mark. A reader's first call starts one day back (`since`).
- `types` (event names) and `filter(event)` choose what is returned; events left out still count as passed for that reader.
- `registerNotificationTools`: `list_unread_activity` reads with `reader: subscriber` and takes `types`;
  the new context option `unreadFilter` lets a service leave events out per connection.
- Stores: optional `getReadPosition` / `setReadPosition` (`ReadPosition`). Memory, SQLite (`notify_read_positions`) and
  PostgreSQL have them; `removeOwner` removes them and `purge` drops positions not updated since the cutoff. A custom
  store without them keeps the owner-wide behaviour. Store contract test added.

## 0.9.0

- `hkaimcp/postgres`: `postgresStore(pool)` and `postgresNotifyStore(pool)` for PostgreSQL. No driver bundled; any
  node-postgres style `query()` works (`pg.Pool` for transactions). Tables are created under an advisory lock;
  `{ schema }` puts them in another schema. Approval, code use, refresh rotation and retries are single conditional
  statements. Run `deliverDue` in one process.
- Store contract tests (`test/store-contract.test.ts`) for every OAuthStore and NotifyStore: memory, SQLite, PostgreSQL.
  CI runs them on PostgreSQL 17.
- Meta Muse: `registerNotificationTools(..., { onPoll })` is called when the connection calls `list_unread_activity`;
  `pollRequest(serviceName, { minutes, what })` is the sentence the owner sends Muse (Muse does not read MCP
  instructions).
- `hkaimcp/oauth` exports the client ID metadata document helpers and types.

## 0.8.0

- OAuth Client ID Metadata Documents (MCP 2025-11-25), opt-in with `clientIdMetadataDocuments: true`: a client whose
  client_id is an HTTPS URL is described by the JSON at that URL, without registering. The server fetches it with the
  webhook SSRF guard (public addresses, pinned DNS, 5 KB, 5 s), checks that its `client_id` is its own URL, that it has
  no secret and uses `none`, and that its redirect URIs pass the usual rules; caches it per `Cache-Control`
  (5 minutes to a day) as a client in the store. Token and revocation calls use the stored copy.
- `PendingView.clientIdHost` (who published the document) and `platform: 'muse'` (muse.ai, meta.ai, meta.com redirect or
  client ID). `detectClient(redirectUri, { clientId })`.
- `sqliteStore.saveClient` replaces a client with the same id; `OAuthStore.saveClient` must do the same.
- `getUrl` (`hkaimcp/webhooks`): a GET with the same SSRF guard as `postWebhook`; responses carry `headers`.
- `hkaimcp check`: new should check `client-id-metadata-documents`.

## 0.7.0

- `hkaimcp check <MCP URL>`: a conformance check for a running MCP service, in any language. It checks the 401 and
  `WWW-Authenticate`, protected resource and authorization server metadata (RFC 9728, RFC 8414), PKCE S256, OAuth errors
  for a bad token or code, and that an unknown client's redirect is never followed. `HKAIMCP_TOKEN` adds the MCP checks
  (initialize, tool names and schemas, `readOnlyHint`, `events/list`); `--register` registers a client to check redirect
  rules and that PKCE is required. A key-only service (no OAuth) gets one `should` failure instead of the OAuth checks.
  Run it with `npx -y --package <release tgz URL> hkaimcp check <url>`.
- `hkaimcp/check`: `checkService(url, options)` and `formatReport(report)` for the same check in code.

## 0.6.0

For services moving an existing notification engine onto `hkaimcp/notify` (first used by hkwallet):

- `emit(owner, type, data, text, { dedupe })`: at most one event per owner and key; returns `null` for a repeat.
- `format(event, target)`: build what each target receives, e.g. id-only webhook bodies (the app reads the content
  with a tool) and full content for MCP events subscribers. Tests go through it too.
- `accept(event, target)`: drop an event for a target on top of its event list (e.g. kinds the owner turned off).
- `headers`: extra headers on every delivery (signature and auth headers still win).
- `onDelivery({ target, event, status, outcome, attempts })`: after every attempt, for activity logs.
- `getEvent(owner, id)` and `history(owner, { limit })` (events newest first, each with its deliveries).
- Stores: `NotifyEvent.dedupe`; `addEvent` returns `false` for a repeated key; new `recentEvents(owner, limit)`;
  `deliveries()` filters by `eventId`. The SQLite store adds the `dedupe` column to existing databases.
  A custom `NotifyStore` needs `recentEvents` and the `eventId` filter.

## 0.5.0

For services moving an existing OAuth server onto hkaimcp without disconnecting anyone (first used by kongroo-dot):

- `tokenFormats: { access, refresh, code, clientSecret }`: keep the full token prefixes a service already issued
  (e.g. `ko_`, `kr_`, `kc_`); tokens issued before the move keep working.
- `authMethods`: limit the client authentication methods registration accepts; without `client_secret_basic` the
  default is `client_secret_post`.
- Optional `OAuthStore.findCode`: a wrong PKCE verifier, client or redirect is refused before the code is used up,
  as the MCP SDK does (the built-in stores implement it).
- A failed client authentication is 401 only with HTTP Basic, otherwise 400 (RFC 6749 5.2, as the MCP SDK does).

## 0.4.0

- `hkaimcp/notify`, for services with a settings screen (first used by 등용문):
  - `addWebhook` takes a `provider` (grok, paseo, bearer, discord, or the default Standard Webhooks) — many per owner;
    `updateWebhook` replaces a platform `secret`.
  - `configure(owner, id, { label, paused, meta })` for any target. Paused targets receive nothing and cannot be tested.
  - `meta` on targets for the service's own data.
  - Tests are kept in the delivery history (`deliveryId` in the result; never unread activity).
  - `deliveries()` returns the event `type` and `createdAt`; target views include `paused`, `meta`, `createdAt`.
  - `maxTargets` per owner (default 20).

## 0.3.0

- `hkaimcp/notify`: notifications to agents per owner (bot, profile, user): an outbox with retries, Grok Bot routines with
  key replacement, Paseo Hub / Bearer / Discord, MCP events subscriptions (OpenAI dots), owner-managed signed webhooks with
  secret rotation, unread activity for polling (Meta Muse), purge. Stores: `sqliteNotifyStore`, `memoryNotifyStore`,
  or your own `NotifyStore`.
- `hkaimcp/mcp`: `registerNotificationTools(server, notifier, { owner, subscriber })` registers the tool names Grok Bot
  routines already use on kongroo-dot and hkwallet (`get/set/test/remove_notification_webhook`, `prepare_grok_webhook`,
  `list_notification_webhook_failures`, `retry_notification_webhook_delivery`, `list_unread_activity`) and `events/*`.
  Peer dependencies: `@modelcontextprotocol/sdk`, `zod`.
- `hkaimcp/oauth`: accepts `offline_access`; it is kept on the grant and not shown as a permission.
- Template uses `hkaimcp/notify` and `hkaimcp/mcp`; `list_notification_failures` is now `list_notification_webhook_failures`.

- Template: removed the Dockerfile and deployment notes; it runs with `npm start`. README has a short table of what each agent needs to connect.
- CI checks the template (a degit copy) against this checkout's library by installing, testing and starting it.

## 0.2.1

- `hkaimcp/oauth`: per-address rate limits on `/register`, `/authorize`, `/token` and `/revoke`, with the MCP SDK's defaults
  (20 registrations an hour; 100 authorizations, 50 token and 50 revoke calls per 15 minutes). Pass the caller's address:
  `oauth.handle(request, { clientAddress })`. Over the limit: `429 too_many_requests` with `Retry-After`. Tune with
  `rateLimits`, or turn off with `rateLimits: false`. Without a `clientAddress` nothing is limited, as in 0.2.0.
- Template: rate limits use the socket address, or proxy headers only with `TRUST_PROXY=true` (before, a faked
  `X-Forwarded-For` got around the login brake). Events and delivery records older than 30 days and expired MCP events
  subscriptions are removed hourly.

## 0.2.0

- `hkaimcp/oauth`: OAuth 2.1 authorization server for MCP (RFC 9728, 8414, 7591, PKCE S256, RFC 8707, refresh rotation, RFC 7009),
  Web-standard `Request`/`Response`, `sqliteStore` (node:sqlite) and `memoryStore`. Tested end to end with the official MCP SDK client.
- `template/`: a working MCP service: Hono, MCP SDK, OAuth consent screen, API keys, notifications to Grok Bot, Paseo Hub, Discord,
  OpenAI dots (MCP events) and Meta Muse (polling), hkaiservice UI, Dockerfile.
- `postWebhook`: the deadline now always fires, even when nothing else keeps the process alive.
- `docs/stack.md`: the service stack standard.

## 0.1.0

- Webhook delivery with SSRF guard and pinned DNS, retry policy, Grok and Standard Webhooks signing, providers, MCP events helpers.
