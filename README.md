# hkaimcp

**English** · [한국어](README.ko.md)

Tools and a service template for connecting an MCP service to **Grok Bot, OpenAI dots, Meta Muse, Paseo Hub**, Codex and Claude Code.

|                                        |                                                                                                                                                                                                  |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`packages/hkaimcp`](packages/hkaimcp) | The library (install from the tgz URL on [Releases](https://github.com/tkfka1/hkaimcp/releases)). OAuth 2.1 authorization server (Web standard, any framework), notifications, signed webhook delivery with an SSRF guard, Grok and Standard Webhooks signatures, MCP events, SQLite and PostgreSQL stores. No runtime dependencies |
| [`template`](template)                 | A working MCP service: Hono + MCP SDK + hkaimcp + [hkaiservice](https://github.com/tkfka1/hkaiservice) screens                                                                                     |
| [`docs/stack.md`](docs/stack.md)       | The standard stack for these services                                                                                                                                                            |

```sh
npx degit tkfka1/hkaimcp/template my-service
```

It collects the connection code that kongroo-dot, hkwallet and 등용문 (deungyongmun) each used to write themselves; all three run on it in
production. Signatures are tested byte for byte against kongroo-dot's implementation, and OAuth end to end with the official MCP SDK client.

## Connecting

| Client | What it needs |
| --- | --- |
| Codex, Claude Code (on your computer) | Nothing. Connect to `http://localhost:8787/mcp` as is |
| Grok Bot, ChatGPT (dots), Meta Muse (connect from the cloud) | One HTTPS address reachable from the internet |

## Checking a service

Checks that a running MCP service answers the way clients expect, whatever language it is written in.

```sh
npx -y --package https://github.com/tkfka1/hkaimcp/releases/download/v0.11.0/hkaimcp-0.11.0.tgz hkaimcp check https://your-service/mcp
HKAIMCP_TOKEN=<key> npx -y --package https://github.com/tkfka1/hkaimcp/releases/download/v0.11.0/hkaimcp-0.11.0.tgz hkaimcp check http://localhost:8787/mcp --register
```

With a token it also checks the tools; with `--register` it also registers a client and checks PKCE. The full list is in the
[library README](packages/hkaimcp/README.md#checking-a-service-hkaimcp-check).

## Letting an AI agent do it

Paste one of these into a coding agent such as Claude Code, Codex or Cursor and replace the `<...>` parts. They carry what the agent cannot
know (that hkaimcp is not on npm, where the template is, what must not be changed). They were tested by giving them, as is, to Grok Build
and Claude Code with nothing else: both installed from the Release URL, left OAuth, the consent page and notifications alone, and passed
their own `npm test`.

**A new service**

```text
Build an MCP service that <does what> from the tkfka1/hkaimcp template.
- Start with `npx degit tkfka1/hkaimcp/template <folder>` and follow the copied AGENTS.md.
- Replace the example feature, notes (src/notes.ts, the note tools in src/mcp.ts, the notes tab on the screen), with <the feature>.
- Keep OAuth, API keys and notifications (Grok Bot, Paseo, Discord, OpenAI dots, Meta Muse) as they are; report what happens in the new feature with notifier.emit.
- Update the tests for the new feature; `npm run check` must pass at the end.
- Finally start the server and, with a key made on its screen, run `HKAIMCP_TOKEN=<key> npx -y --package https://github.com/tkfka1/hkaimcp/releases/download/v0.11.0/hkaimcp-0.11.0.tgz hkaimcp check http://localhost:8787/mcp --register`. No `must` check may fail.
```

**An existing service**

```text
Move this service's MCP connection code onto hkaimcp. First read https://raw.githubusercontent.com/tkfka1/hkaimcp/main/llms.txt.
- hkaimcp is not on npm. Install it with `npm i https://github.com/tkfka1/hkaimcp/releases/download/v0.11.0/hkaimcp-0.11.0.tgz`.
- Replace hand-written OAuth, webhook signing and sending, and private-address blocking with hkaimcp's oauth, webhooks, providers and events. Do not add features that are not there.
- Do not change what connected agents rely on: the MCP URL, scope names, token format, notification bodies.
- Run the tests before and after and show the results. Also start the server and run `npx -y --package https://github.com/tkfka1/hkaimcp/releases/download/v0.11.0/hkaimcp-0.11.0.tgz hkaimcp check <MCP URL>` before and after; no `must` check may fail.
```

**A new notification**

```text
Tell connected agents when <event> happens. Add the event to EVENTS in src/notify.ts and send it with notifier.emit.
Check with tests that Grok Bot, Paseo, Discord, OpenAI dots and Meta Muse all receive it.
```

To keep agents following these rules:

- **Existing repository**: paste [`agents/AGENTS.snippet.md`](agents/AGENTS.snippet.md) into its `AGENTS.md` (or `CLAUDE.md`). Services made from the template already have it.
- **Claude Code skill**: copy [`skills/hkaimcp/`](skills/hkaimcp/SKILL.md) to the project's `.claude/skills/hkaimcp/`. It is used for requests like "MCP service", "OAuth" or "webhook notifications".
- **Agents that read the web**: [`llms.txt`](llms.txt) is the docs index.

## Stability

From 1.0 the public API follows semantic versioning; [STABILITY.md](STABILITY.md) says exactly what is covered.

## Development

```sh
npm ci
npm run check                        # lint, build, typecheck, test (the library, and the template on the released library)
./scripts/template-check.sh          # test and run a degit copy against this checkout's library
HKAIMCP_TEST_POSTGRES=postgres://... npm test -w hkaimcp   # also run the store tests on PostgreSQL (CI does)
```

## Releasing

1. Bump the version in `packages/hkaimcp/package.json` and `CHANGELOG.md`.
2. `git tag -a vX.Y.Z -m "hkaimcp X.Y.Z" && git push origin vX.Y.Z`. CI checks it and uploads the tgz to a GitHub Release
   (and publishes to npm if the repository secret `NPM_TOKEN` exists).
3. Point the hkaimcp URL in `template/package.json` (and the docs) at the new version.

## License

MIT
