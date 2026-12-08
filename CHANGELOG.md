# Changelog

## Unreleased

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
