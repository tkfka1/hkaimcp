# AGENTS.md

This service follows the hkyo stack ([docs/stack.md](https://github.com/tkfka1/hkaimcp/blob/main/docs/stack.md)). Keep it that way.

## Stack

- Node 24, TypeScript run directly (type stripping). No build step for the server. Use only erasable syntax:
  no `enum`, no `namespace`, no constructor parameter properties. Import local files with the `.ts` extension.
- HTTP: Hono. MCP: `@modelcontextprotocol/sdk` (`McpServer` + `WebStandardStreamableHTTPServerTransport`, stateless).
- OAuth, webhooks, signing, SSRF guard: `hkaimcp`. Do not re-implement them. Docs: https://raw.githubusercontent.com/tkfka1/hkaimcp/main/llms.txt
- hkaimcp is installed from the GitHub Release URL in `package.json`; it is not on npm (`npm install hkaimcp` fails).
  To upgrade, change the version in that URL (see https://github.com/tkfka1/hkaimcp/releases).
- Storage: `node:sqlite` (`src/db.ts`). Validation: `zod`.
- UI: hkaiservice (CSS + `hk.js` from the CDN), plain HTML/JS in `public/`. Follow hkaiservice's DESIGN.md.
- Lint/format: Biome. Tests: `node --test`.

## Rules

- Replace the example domain (`src/notes.ts`, the note tools in `src/mcp.ts`, the 메모 tab) with the service's own features.
- Register MCP tools inside the scope checks in `src/mcp.ts`: read tools under `read`, anything that changes data under `write`.
  Give every tool `annotations` (readOnlyHint, destructiveHint, openWorldHint).
- When something happens that agents should hear about, call `notifier.emit(OWNER, type, data, text)` and add the type to `EVENTS` in `src/notify.ts`. Notification tools come from `registerNotificationTools`; do not write your own.
- Webhook URLs always go through `notifier` (which uses hkaimcp's guard). Never `fetch` a user-supplied URL directly.
- Store secrets only as hashes unless they must be read back to sign (webhook secrets).
- State-changing web routes require a same-origin request (see `/api` in `src/app.ts`).
- Web text is Korean, short, and plain. Put all dynamic text in the DOM with `textContent`.
- Run `npm run check` before finishing, then `npm start` and run `HKAIMCP_TOKEN=<key from the web screen> npx -y --package https://github.com/tkfka1/hkaimcp/releases/download/v0.10.0/hkaimcp-0.10.0.tgz hkaimcp check http://localhost:8787/mcp --register`; no `must` check may fail.
- Add a test in `test/` for new behaviour; tests use the real server and the official MCP client.
