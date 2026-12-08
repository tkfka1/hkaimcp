## MCP connection: hkaimcp

This service connects to AI agents (Grok Bot, OpenAI dots, Meta Muse, Paseo, Codex, Claude Code) through hkaimcp.
Docs index: https://raw.githubusercontent.com/tkfka1/hkaimcp/main/llms.txt

- Install from the GitHub Release, not npm (it is not on the registry):
  `npm i https://github.com/tkfka1/hkaimcp/releases/download/v0.2.0/hkaimcp-0.2.0.tgz`
- OAuth for MCP: `createOAuthServer` from `hkaimcp/oauth`. Do not write another authorization server.
- Webhooks: send with `postWebhook` and a provider from `hkaimcp/providers` (grok, paseo, bearer, discord, mcpEvents). Never `fetch` a user-supplied URL.
  Check the URL when it is saved too. In tests, loopback is refused: pass `lookup` + `transport` options (see the template's test/helpers.ts).
- MCP tools: register read tools under the `read` scope and changes under `write`, with annotations.
- Reference implementation: the template at https://github.com/tkfka1/hkaimcp/tree/main/template (src/app.ts, src/mcp.ts, src/notify.ts).
