# Changelog

## 0.2.0

- `hkaimcp/oauth`: OAuth 2.1 authorization server for MCP (RFC 9728, 8414, 7591, PKCE S256, RFC 8707, refresh rotation, RFC 7009),
  Web-standard `Request`/`Response`, `sqliteStore` (node:sqlite) and `memoryStore`. Tested end to end with the official MCP SDK client.
- `template/`: a working MCP service: Hono, MCP SDK, OAuth consent screen, API keys, notifications to Grok Bot, Paseo Hub, Discord,
  OpenAI dots (MCP events) and Meta Muse (polling), hkaiservice UI, Dockerfile.
- `postWebhook`: the deadline now always fires, even when nothing else keeps the process alive.
- `docs/stack.md`: the service stack standard.

## 0.1.0

- Webhook delivery with SSRF guard and pinned DNS, retry policy, Grok and Standard Webhooks signing, providers, MCP events helpers.
