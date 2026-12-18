# hkaimcp

**English** · [한국어](README.ko.md)

Connect your MCP service to **Grok Bot, Paseo Hub, OpenAI dots, Meta Muse** and webhooks. An **OAuth 2.1 authorization
server for MCP**, notifications with signed delivery, an SSRF guard and MCP events (`events/subscribe`) in one place.

To start from a working service, use the template: `npx degit tkfka1/hkaimcp/template my-service`

It was taken out of the connection code that [kongroo-dot](https://kongroo-dot.hkyo.kr), hkwallet and
[등용문](https://github.com/tkfka1/deungyongmun) each wrote themselves; all three now run on it. Signatures are tested byte for
byte against kongroo-dot's implementation.

- **No runtime dependencies.** Only `node:crypto`, `node:net`, `node:http(s)` and `node:sqlite` from Node.js 22.13 or later.
- **Does not wrap the MCP SDK.** Use the official `@modelcontextprotocol/sdk` as is and add the pieces you need.
- **Any HTTP framework.** Hono, Express or your own server: the OAuth server takes a Web `Request` and returns a `Response`.

## Install

From the GitHub Release (no npm account needed):

```sh
npm i https://github.com/tkfka1/hkaimcp/releases/download/v1.1.0/hkaimcp-1.1.0.tgz
```

For a newer version, change the version in the URL (see [Releases](https://github.com/tkfka1/hkaimcp/releases)).

## Providers

| Provider                                                              | `id`         | Delivery   | Who makes the secret                                               | Signature                                                        |
| --------------------------------------------------------------------- | ------------ | ---------- | ------------------------------------------------------------------ | ---------------------------------------------------------------- |
| [Grok Bot](https://docs.grok.com/grok-bot/routine-triggers)           | `grok`       | Webhook    | The service (`generateSecret`) → the bot stores it with the routine's `set_sender_secret` | `X-Grokbot-Signature: t=<seconds>,v1=<hex>`                      |
| [Paseo Hub](https://paseo.sh/docs/hub/triggers/webhooks)              | `paseo`      | Webhook    | The Hub issues it                                                  | `Authorization: Bearer <key>`                                    |
| Bearer webhook                                                        | `bearer`     | Webhook    | The receiver                                                       | `Authorization: Bearer <key>`                                    |
| Discord                                                               | `discord`    | Webhook    | The receiver (the URL is the key)                                  | None                                                             |
| [OpenAI dots](https://developers.openai.com/plugins/build/mcp-events) | `mcp-events` | MCP events | The client, in `events/subscribe`                                  | [Standard Webhooks](https://www.standardwebhooks.com) (`whsec_`) |
| Meta Muse                                                             | `muse`       | Polling    | —                                                                  | A custom connector's scheduled task calls an MCP tool            |

## Usage

### OAuth 2.1 (Grok Bot, ChatGPT, Muse and Claude connect with just the MCP URL)

An authorization server that follows the MCP authorization spec: RFC 9728 resource metadata, RFC 8414 server metadata,
RFC 7591 dynamic registration, PKCE (S256 only), RFC 8707 resource indicators, refresh token rotation and RFC 7009
revocation. Tested end to end with the official MCP SDK's OAuth client.

```ts
import { createOAuthServer, sqliteStore } from 'hkaimcp/oauth';

const oauth = createOAuthServer({
  issuer: 'https://notes.example.com',
  resource: 'https://notes.example.com/mcp',
  consentUrl: 'https://notes.example.com/oauth/consent', // your consent page
  scopes: { read: 'Read notes', write: 'Change notes' },
  store: sqliteStore(db), // node:sqlite; postgresStore(pool) for PostgreSQL; or implement OAuthStore
});

// 1. The OAuth paths (/.well-known/*, /register, /authorize, /token, /revoke).
//    With clientAddress (the visitor's IP) requests are rate limited per address (the MCP SDK's defaults).
app.use('*', async (c, next) => (await oauth.handle(c.req.raw, { clientAddress })) ?? next());

// 2. MCP: check the token; without one, 401 so the client starts OAuth.
const access = await oauth.authenticate(request.headers.get('authorization'));
if (!access) return oauth.unauthorized();
access.scopes; // e.g. ['read']. Tools you do not register for a scope are not visible

// 3. The consent page (signed-in owner only, same-origin POST only)
const view = await oauth.pending(requestId); // app name, where it returns, requested scopes, platform
const redirectTo = await oauth.approve(requestId, { subject: userId, scopes: ['read'] }); // or oauth.deny(requestId)
```

- Tokens, codes and client secrets are stored only as SHA-256 hashes. Change the prefix (`hkm_at_…`) with `tokenPrefix`.
- Redirect URIs must be HTTPS, loopback HTTP (CLIs) or an app scheme (`cursor://`); your own origins are refused.
- Code reuse, another client's code or refresh token, and two concurrent refreshes (only one succeeds) are all tested.
- Do not put CSP `form-action` on the consent page: browsers also apply it to the redirect to the agent after approval.
- `oauth.grants(subject)` and `oauth.revokeGrant(subject, id)` list and disconnect connected apps.
- Moving an OAuth server already in production: keep the existing token format (e.g. `ko_`) with `tokenFormats` and write an
  `OAuthStore` over the existing tables, and connected clients stay connected. `authMethods` limits client authentication methods.
- `offline_access` is accepted. It is not shown as a permission and is kept on the grant.
- `extraResources`: more MCP endpoints on the same origin (one per tenant or connected site, e.g. `/kongroo/mcp`) behind the
  same sign-in. Return `{ name }` for a URL that exists. A token works only for the endpoint it was approved for: call
  `authenticate(header, endpoint)` and `unauthorized(invalid, endpoint)` with the endpoint that was requested.
- `clientIdMetadataDocuments: true`: a client whose client_id is an HTTPS URL (OAuth Client ID Metadata Documents, MCP
  2025-11-25) is checked against the JSON at that URL instead of registering. Public addresses only, up to 5 KB, cached per
  `Cache-Control` (5 minutes to a day) in the store. Its `client_id` must be its own URL, it may not carry a secret, and only
  its listed redirect URIs are used. Show `view.clientIdHost` (who published it) on the consent page. The store's client id
  must accept URLs. Example: [docs/examples/client-metadata.json](https://github.com/tkfka1/hkaimcp/blob/main/docs/examples/client-metadata.json).
- `view.platform`: the platform recognised from the redirect URI or client_id domain (`grok`: cursor.com; `muse`:
  muse.ai, meta.ai, meta.com). The name an app gives itself is not used.
- Rate limits: 20 registrations an hour, 100 authorizations and 50 token or revoke calls per 15 minutes, per address. Over the
  limit: `429` with `Retry-After`. Change them with `rateLimits` or turn them off with `false`. Counted in memory, so per process.

### Notifications (`hkaimcp/notify`, `hkaimcp/mcp`)

A notification engine per owner (bot, profile, user): a delivery queue with retries, Grok routine key replacement, Paseo,
Bearer and Discord webhooks, dots subscriptions, signed webhooks the owner manages, and unread activity for polling (Muse).

```ts
import { createNotifier, sqliteNotifyStore } from 'hkaimcp/notify';
import { NOTIFICATION_INSTRUCTIONS, registerNotificationTools } from 'hkaimcp/mcp';

const notifier = createNotifier({ store: sqliteNotifyStore(db), events: EVENTS, serviceName: 'My service' });
notifier.start(); // sends what is due every 2 seconds

// When something happens (owner = a bot id, profile id…)
await notifier.emit(owner, 'note.created', { noteId }, 'A new note', { dedupe: `note:${noteId}` });

// When building the MCP server: the notification tools (same names as kongroo-dot and hkwallet) and events/list|subscribe|unsubscribe
registerNotificationTools(server, notifier, { owner, subscriber: `grant:${grantId}`, write: scopes.includes('write') });
```

- The tool names are the ones Grok bot routines already use: `get/set/test/remove_notification_webhook`,
  `prepare_grok_webhook`, `list_notification_webhook_failures`, `retry_notification_webhook_delivery`,
  `list_unread_activity`, and `set_unread_activity_events`.
- For a settings screen: `status`, `addWebhook` (choose a provider, many per owner; signed Standard Webhooks by default),
  `updateWebhook` (a new signing key signs together with the old one for 5 minutes), `configure` (name, pause, the
  service's own `meta`), `deliveries` (tests are kept too), `failures`, `retry`. Up to 20 targets per owner by default.
- `emit(..., { dedupe })` sends one event per key; `format`, `accept`, `headers` and `onDelivery` shape what each target
  gets; `history` and `getEvent` read past events.
- Owners never mix: another owner's targets and failures are reported as not found.
- When a key or connection is removed, call `removeSubscriber(owner, subscriber)` and `removeReader(owner, subscriber)`;
  when an owner is deleted, `removeOwner(owner)`.
- Stores: `sqliteNotifyStore` (node:sqlite; works inside the service's own transaction), `postgresNotifyStore`,
  `memoryNotifyStore`, or your own `NotifyStore`.

### Sending one webhook yourself

```ts
import { grok, postWebhook, deliveryOutcome, retryDelay } from 'hkaimcp';

// Once, when connecting: make a secret, store it and give it to the bot.
const secret = grok.generateSecret!();

// For each notification
const { body, headers } = grok.request({ id: 'grok:bot_1', secret }, { id: eventId, payload: { id: eventId, type: 'dm' } });
let status = 0;
try {
  status = (await postWebhook(routineUrl, body, headers)).status;
} catch {
  // The address was refused (blocked_address), it timed out (timeout), or a network error
}
const outcome = deliveryOutcome(status, attempts); // 'delivered' | 'retry' | 'failed'
if (outcome === 'retry') scheduleAt(Date.now() + retryDelay(attempts));
```

`postWebhook` refuses:

- With the `public` policy (default): anything but HTTPS to a public host name without a port. If **any** DNS answer is a
  private, loopback, link-local or cloud metadata address, the request is refused.
- It connects only to the address it checked, so DNS changing between the check and the connection (DNS rebinding) is safe.
- An 8 second timeout and a 4 KB response cap.
- Apps that run on your own computer use `{ policy: 'local' }`: private network addresses and HTTP inside a private network
  are allowed; loopback and metadata addresses are still refused.

### MCP events (OpenAI dots)

```ts
import { listEvents, parseSubscribeParams, subscriptionId, verifyCallback, refreshBefore, mcpEvents, VERIFICATION_FAILED } from 'hkaimcp';

const events = [{ name: 'dm.created', description: 'A DM was sent to this bot.', payloadSchema: { type: 'object' } }];

// events/list
listEvents(events);

// events/subscribe
const sub = parseSubscribeParams(params, { names: events.map((e) => e.name) });
const id = subscriptionId(botId, sub.url, sub.name);
await verifyCallback({ id, url: sub.url, secret: sub.secret }); // on failure, answer JSON-RPC VERIFICATION_FAILED (-32015)
save({ id, url: sub.url, secret: sub.secret, expiresAt: refreshBefore(sub.ttlMs) });

// When the event happens
const { body, headers } = mcpEvents.request({ id, secret }, { id: eventId, payload });
```

### Verifying on the receiving side

```ts
import { verifyGrokWebhook, verifyStandardWebhook } from 'hkaimcp/signing';

verifyGrokWebhook(req.headers['x-grokbot-signature'], rawBody, secret);
verifyStandardWebhook({ headers: req.headers, body: rawBody, secret: 'whsec_...' });
```

### PostgreSQL (`hkaimcp/postgres`)

Keep OAuth and notifications in PostgreSQL instead of SQLite. No driver is bundled: pass anything with node-postgres'
`query(text, values)` (a `pg.Pool` is best: transactions use `connect()`).

```ts
import pg from 'pg';
import { postgresNotifyStore, postgresStore } from 'hkaimcp/postgres';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const oauth = createOAuthServer({ ..., store: postgresStore(pool) });
const notifier = createNotifier({ ..., store: postgresNotifyStore(pool) });
```

- The tables (`oauth_*`, `notify_*`) are created on first use, under an advisory lock so several processes can start at once.
- `{ schema: 'mcp' }` puts them in another schema.
- Approval, code use, refresh rotation and retries are single conditional UPDATE/DELETE statements: of concurrent calls, one wins.
- **Several processes can deliver** (`deliverDue`, `start`): the store hands out due deliveries one at a time
  (`claimDue`, `FOR UPDATE SKIP LOCKED`), so each is sent by one process. A delivery a process stopped on is sent again
  after 60 seconds (`leaseMs`): delivery is at least once. The SQLite store does the same for processes sharing one file.
- `test/store-contract.test.ts` checks that the memory, SQLite and PostgreSQL stores keep the same rules; run it on your own store too.

### Meta Muse (an app without webhooks)

Muse does not read MCP `instructions` and treats tool results as data, not instructions. A recurring check only exists if
the person asks Muse for it.

- `pollRequest('My service')` is the Korean sentence the owner sends Muse ("check list_unread_activity on the My service
  connector every 30 minutes and tell me if there is anything new"). Show it on the consent page and next to the connection
  (`view.platform === 'muse'`).
- `registerNotificationTools(server, notifier, { ..., onPoll })` is called whenever the connection calls
  `list_unread_activity`. Keep the time to show that it really checks ("checked 10 minutes ago").
- Unread activity is counted **per connection** (0.10): `list_unread_activity` remembers how far that connection
  (`subscriber`) has read, so it never gets an event twice, and another app reading first does not take it away. Muse calls
  with `markRead: false`; its place still moves (`markRead` only sets the owner-wide read mark). A connection's first call
  starts one day back.
- `types` chooses event names; the service filters further with `unreadFilter` (e.g. leave out "this app connected").
  In code: `notifier.unread(owner, { reader, types, filter, since })`.
- A connection's events can be **saved** (0.11): `configureReader(owner, reader, { events, meta })`, or the app calls
  `set_unread_activity_events`. The service keeps its own conditions (e.g. auto-trading profiles) in `meta`.
- Unread events stay until read, so nothing that happens between two checks is lost.
- Behind Cloudflare: Muse's MCP calls go out with Python urllib's default User-Agent, which Cloudflare's Browser Integrity
  Check blocks (403, error 1010). If OAuth sign-in works but `initialize` gets 403, this is why. Skip Browser Integrity Check
  for the MCP host (a WAF custom rule `skip` → `bic`); `/mcp` needs an OAuth token anyway.

### Checking a service (`hkaimcp check`)

Checks that a running MCP service answers the way Claude, ChatGPT (dots), Grok Bot, Codex and other clients expect. Any
language: all it needs is the URL.

```sh
npx -y --package https://github.com/tkfka1/hkaimcp/releases/download/v1.1.0/hkaimcp-1.1.0.tgz \
  hkaimcp check https://your-service/mcp
```

- By default: the 401 and `WWW-Authenticate` for a request without a token, protected resource and authorization server
  metadata (RFC 9728, 8414), PKCE S256, errors for a bad token or code, and that an unregistered redirect is never followed.
  It only reads and sends requests that must be refused.
- `HKAIMCP_TOKEN=<token or key>`: also connects over MCP and checks `initialize`, the tool list (name rules, schemas,
  `readOnlyHint`) and `events/list`.
- `--register`: registers a client to check redirect validation and that PKCE is required (the client stays registered).
- `--json` prints JSON; `--strict` also exits 1 on a failed `should` check. By default only `must` failures exit 1.
- A service that takes only keys, no OAuth (for Codex and Claude Code), skips the OAuth checks and fails one `should`
  check, `oauth-offered`.

In code: `checkService(url, { token, register })` from `hkaimcp/check`.

## Subpaths

| Path                | What                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------- |
| `hkaimcp/oauth`     | `createOAuthServer`, `sqliteStore`, `memoryStore`, client ID metadata documents         |
| `hkaimcp/notify`    | `createNotifier`, `sqliteNotifyStore`, `memoryNotifyStore`                              |
| `hkaimcp/mcp`       | `registerNotificationTools`, `NOTIFICATION_INSTRUCTIONS`                                |
| `hkaimcp/webhooks`  | `postWebhook`, `getUrl`, `parseCallbackUrl`, `isAllowedAddress`, `deliveryOutcome`, `retryDelay` |
| `hkaimcp/signing`   | Grok signatures, Standard Webhooks signing and verification, secrets                   |
| `hkaimcp/providers` | Provider definitions, `getProvider`, `detectClient`, `pollRequest`                     |
| `hkaimcp/events`    | Server-side helpers for MCP events                                                     |
| `hkaimcp/postgres`  | `postgresStore`, `postgresNotifyStore` (no driver; pass a `pg.Pool`)                   |
| `hkaimcp/check`     | `checkService`, `formatReport` (the `hkaimcp check` command)                           |

Every error is an `HkaimcpError` with a `code`: `invalid_url`, `insecure_url`, `blocked_address`, `unresolvable`,
`invalid_secret`, `response_too_large`, `challenge_failed`, `timeout`.

What semantic versioning covers is in [STABILITY.md](https://github.com/tkfka1/hkaimcp/blob/main/STABILITY.md).

## Roadmap

[docs/roadmap.md](https://github.com/tkfka1/hkaimcp/blob/main/docs/roadmap.md)

## Development

From the repository root:

```sh
npm ci
npm run check   # lint, build, typecheck, test (the library and the template)
HKAIMCP_TEST_POSTGRES=postgres://... npm test -w hkaimcp   # also run the store tests on PostgreSQL
```

`test/compat.test.ts` compares signatures with kongroo-dot's implementation when `HKAIMCP_KONGROO` points at a kongroo-dot
checkout, and is skipped otherwise.

## License

MIT
