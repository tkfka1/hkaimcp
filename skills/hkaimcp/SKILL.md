---
name: hkaimcp
description: Build or change an MCP server that AI agents connect to (Grok Bot, ChatGPT / OpenAI dots, Meta Muse, Paseo, Codex, Claude Code) with hkaimcp. Use when starting a new MCP service, adding OAuth to an MCP endpoint, sending webhook notifications to agents, supporting MCP events (events/subscribe), or moving hand-written OAuth/webhook code onto hkaimcp.
---

# hkaimcp

Docs index: https://raw.githubusercontent.com/tkfka1/hkaimcp/main/llms.txt — read it first when you need an API detail.

## Install

hkaimcp is not on npm. `npm install hkaimcp` returns 404. Use the GitHub Release tarball:

```sh
npm i https://github.com/tkfka1/hkaimcp/releases/download/v0.10.1/hkaimcp-0.10.1.tgz
```

Check https://github.com/tkfka1/hkaimcp/releases for a newer version and use its URL.

## New service

1. `npx degit tkfka1/hkaimcp/template <dir> && cd <dir> && npm install && cp .env.example .env`
2. Read `AGENTS.md` in the copy and follow it.
3. Replace the example feature: `src/notes.ts`, the note tools in `src/mcp.ts`, the 메모 tab in `public/`. Keep OAuth, API keys and notifications.
4. When something agents should hear about happens, call `notifier.emit(OWNER, type, data, text)` and add the type to `EVENTS` in `src/notify.ts`.
5. Rename `tokenPrefix` in `src/config.ts`. Update tests in `test/` for the new feature.
6. `npm run check` must pass.
7. Start the server and run `HKAIMCP_TOKEN=<key> npx -y --package https://github.com/tkfka1/hkaimcp/releases/download/v0.10.1/hkaimcp-0.10.1.tgz hkaimcp check http://localhost:8787/mcp --register` with a key from the web screen. No `must` check may fail.

## Existing service

1. Install (above). Find the hand-written pieces: OAuth endpoints, token hashing, PKCE, webhook signing (`X-Grokbot-Signature`, `webhook-signature`), private-IP checks before sending webhooks.
2. Replace them with `createOAuthServer` (`hkaimcp/oauth`) and `createNotifier` + `registerNotificationTools` (`hkaimcp/notify`, `hkaimcp/mcp`). Keep the notification tool names: they are the ones Grok Bot routines already call.
3. Keep what clients already depend on: MCP URL, scope names, token prefix, payload shapes. If stored tokens cannot be migrated, say that existing connections must reconnect.
4. Mount `oauth.handle(request)` before other routes; on `/mcp` call `oauth.authenticate(header)` and return `oauth.unauthorized()` when it is missing.
5. Run the project's checks and the official MCP SDK client against the server.

## Gotchas

- The consent page must not send CSP `form-action`: browsers apply it to the redirect back to the agent and block the approval.
- The consent POST must check `Origin` and the signed-in owner before calling `approve`.
- `issuer` must be an origin without a path; `resource` is the full MCP URL.
- Check webhook URLs when saving them (`parseCallbackUrl` + `resolveDestination`), not only on send.
- Tests: `postWebhook` refuses loopback. Point a test at a local receiver with `{ lookup: async () => [{ address: '93.184.215.14', family: 4 }], transport: (req, signal) => nodeTransport({ ...req, destination: { address: '127.0.0.1', family: 4 } }, signal) }` (or `policy: 'local'` with a private address). See template/test/helpers.ts.
- Webhook policy: `public` for hosted services (HTTPS, public addresses only), `local` for apps on the user's machine.
- Grok Bot: the service creates the key (`grok.generateSecret()`); the bot stores it with the routine's `set_sender_secret`; switch to a new routine or key only after a test delivery gets 2xx.
- OpenAI dots: verify the callback with `verifyCallback` before saving a subscription; map failures to JSON-RPC `-32015` with `{ reason }`.
- Meta Muse has no push: expose a polling tool (the template's `list_unread_activity`).
