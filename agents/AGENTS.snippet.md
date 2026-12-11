## MCP connection: hkaimcp

This service connects to AI agents (Grok Bot, OpenAI dots, Meta Muse, Paseo, Codex, Claude Code) through hkaimcp.
Docs index: https://raw.githubusercontent.com/tkfka1/hkaimcp/main/llms.txt

- Install from the GitHub Release, not npm (it is not on the registry):
  `npm i https://github.com/tkfka1/hkaimcp/releases/download/v0.11.0/hkaimcp-0.11.0.tgz`
- OAuth for MCP: `createOAuthServer` from `hkaimcp/oauth`. Do not write another authorization server.
- Notifications: `createNotifier` (`hkaimcp/notify`) per owner, and `registerNotificationTools` (`hkaimcp/mcp`) for the MCP tools. Never `fetch` a user-supplied URL.
  Check the URL when it is saved too. In tests, loopback is refused: pass `lookup` + `transport` options (see the template's test/helpers.ts).
- MCP tools: register read tools under the `read` scope and changes under `write`, with annotations.
- Before finishing, start the server and run `npx -y --package https://github.com/tkfka1/hkaimcp/releases/download/v0.11.0/hkaimcp-0.11.0.tgz hkaimcp check <MCP URL>` (add `HKAIMCP_TOKEN=<key>` to check the tools). No `must` check may fail.
- Reference implementation: the template at https://github.com/tkfka1/hkaimcp/tree/main/template (src/app.ts, src/mcp.ts, src/notify.ts).
