# MCP service template

**English** · [한국어](README.ko.md)

A template for starting a service that AI agents use over MCP, built with [hkaimcp](https://github.com/tkfka1/hkaimcp) and
[hkaiservice](https://github.com/tkfka1/hkaiservice). The screens are in Korean; change the text in `public/` and
`src/pages.ts` for another language.

```sh
npx degit tkfka1/hkaimcp/template my-service
cd my-service
npm install
cp .env.example .env   # change OWNER_PASSWORD
npm run dev            # http://localhost:8787
```

## What is inside

| | |
| --- | --- |
| **MCP** | `/mcp` (Streamable HTTP, stateless, JSON responses) with the official MCP SDK |
| **OAuth 2.1** | Grok Bot, ChatGPT (dots), Meta Muse and Claude connect with just the MCP URL: dynamic registration, client ID metadata documents, PKCE, a consent page, read/write scopes, refresh rotation, disconnecting |
| **API keys** | Fixed Bearer keys for tools without OAuth (Codex CLI, Claude Code, Paseo) |
| **Notifications** | Grok Bot routines (with signing-key replacement), Paseo Hub and Bearer webhooks, Discord, OpenAI dots (MCP events subscriptions), Meta Muse (a scheduled task calls `list_unread_activity`, unread counted per connection). Retries, a failure list, sending again |
| **Security** | SSRF guard (private and metadata addresses blocked, DNS pinned), tokens stored only as hashes, consent and write requests only from the same origin, CSP, per-address rate limits (sign-in, OAuth registration and tokens) |
| **Retention** | Events and delivery records older than 30 days and expired dots subscriptions are removed every hour |
| **Screens** | The hkaiservice shell (side menu, dark mode, mobile). HTML + JS without a build |
| **Storage** | One `node:sqlite` file (`DATA_DIR/app.db`) |
| **Running** | `npm start`. Node 24 runs the TypeScript directly (no build) |

The example feature is **notes**. Replace `src/notes.ts`, the note tools in `src/mcp.ts` and the notes tab on the screen
with your service's feature.

## Layout

```
src/
  main.ts     starts the server and the notification delivery loop
  app.ts      routes: OAuth, /mcp, sign-in, the consent page, /api
  mcp.ts      MCP tools (which tools a token sees depends on its scopes)
  notes.ts    the example feature: replace it
  notify.ts   notifications: events, delivery queue, Grok, Paseo, Discord, dots, Muse
  auth.ts     owner sign-in, API keys
  pages.ts    sign-in and consent page HTML
  config.ts   environment variables
  db.ts       SQLite tables
public/       the web screens (index.html, app.js)
test/         tests against the real server with the official MCP SDK client
```

## Connecting agents

| Client | What it needs |
| --- | --- |
| Codex, Claude Code (on your computer) | Nothing. Connect to `http://localhost:8787/mcp` as is |
| Grok Bot, ChatGPT (dots), Meta Muse (connect from the cloud) | One HTTPS address reachable from the internet |

| Client | How |
| --- | --- |
| Grok Bot | Add `https://<your address>/mcp` as a connector; the consent page opens. The bot sets up its own notifications: `prepare_grok_webhook` → the routine's `set_sender_secret` → `test_notification_webhook` |
| OpenAI dots (ChatGPT) | Add the MCP URL to a plugin and approve. The dot subscribes to `note.created` with `events/subscribe` |
| Meta Muse | Register the MCP URL as a custom connector. Muse does not read MCP instructions, so send it the sentence shown on the consent page ("check list_unread_activity every 30 minutes and tell me what is new") to create a recurring task |
| Paseo Hub | Create a `webhook.received` trigger and put its URL and key in `set_notification_webhook` (or the screen) |
| Codex CLI | On the screen, **에이전트 연결 → 키 만들기**, then `codex mcp add my-service --url <MCP URL> --bearer-token-env-var MCP_KEY` |
| Claude Code | `claude mcp add --transport http my-service <MCP URL> --header "Authorization: Bearer <key>"` |

## Environment variables

| Name | Default | What |
| --- | --- | --- |
| `PUBLIC_URL` | `http://localhost:8787` | The address (origin) people and agents use. The OAuth and MCP URLs are made from it |
| `OWNER_PASSWORD` | (required, 12+ characters) | The password for signing in and approving connections |
| `PORT` | `8787` | |
| `DATA_DIR` | `./data` | Where the SQLite file goes |
| `SERVICE_NAME` | `내 MCP 서비스` | The name shown on the screens and to agents |
| `TRUST_PROXY` | `false` | `true` only behind a proxy (the client address is read from proxy headers) |
| `WEBHOOK_POLICY` | `public` | `public`: public HTTPS webhooks only. `local`: private network addresses too, for running on your own computer |

Change the token prefix (`app_at_…`, `app_key_…`) to your service's name with `tokenPrefix` in `src/config.ts`.

## Checking

```sh
npm run check   # lint, typecheck, test
```

The tests start a real HTTP server and use the official MCP SDK client to check the OAuth connection (consent page
included), the tools per scope, API keys, each provider's signed webhooks, dots subscription verification, per-connection
unread activity, and retries and failures.
