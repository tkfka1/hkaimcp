# Standard service stack

**English** · [한국어](stack.ko.md)

What hkyo services (kongroo-dot, hkwallet, 등용문 and others) follow when they are built or rebuilt, so the same problem is
not solved differently in every service. AI agents follow this document when they start a project.

## Defaults

| Area              | Standard                                                                                                   | Why                                                                                   |
| ----------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Language, runtime | **TypeScript, Node 24** (run directly with type stripping)                                                 | One language for screens and server. The official MCP SDK ships here first            |
| HTTP              | **Hono**                                                                                                   | Web standard Request/Response; fits the MCP SDK's Web standard transport and hkaimcp |
| MCP               | `@modelcontextprotocol/sdk` + **hkaimcp**                                                                  | OAuth, webhooks, signatures and the SSRF guard are not rebuilt                        |
| Screens           | **hkaiservice** (small screens: HTML + JS without a build; large ones: React + Vite)                       | The same shell and design tokens                                                      |
| Validation        | zod                                                                                                        |                                                                                       |
| Database          | Apps for one person or on your own computer: `node:sqlite`. Hosted services with many users: **PostgreSQL** (`hkaimcp/postgres`) |                                    |
| Lint, format      | **Biome** only                                                                                             | One tool instead of ESLint + Prettier                                                 |
| Tests             | `node --test`, against the real server with the official MCP client                                        |                                                                                       |

## Exceptions

- Projects whose platform picks the language stay as they are: Roblox (Luau), Jellyfin plugins (C#), game save tools.
- Python only when numeric or ML libraries such as numpy, pandas or PyTorch are really needed. Even then a TypeScript
  service handles the web, MCP and OAuth, and Python only computes.
- Services already on Oracle move to PostgreSQL when they are reworked. New services do not use Oracle.

## Starting

```sh
npx degit tkfka1/hkaimcp/template my-service
```

The template's `AGENTS.md` carries these rules. For an existing repository, paste this into its AGENTS.md:

```md
## Stack

Follow https://github.com/tkfka1/hkaimcp/blob/main/docs/stack.md: Node 24 + TypeScript, Hono, MCP SDK + hkaimcp,
hkaiservice UI, zod, node:sqlite or PostgreSQL, Biome, node --test. Do not add another HTTP framework, linter or language.
```
