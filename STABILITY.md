# Stability

From 1.0.0, hkaimcp follows [semantic versioning](https://semver.org). This page says what a version number promises.

- **Patch** (1.0.x): fixes only. Nothing you rely on changes.
- **Minor** (1.x.0): new things that do not break existing code, data or connected agents.
- **Major** (2.0.0): anything below that changes incompatibly. It is listed in `CHANGELOG.md` with what to do.

Something to be removed is first marked deprecated (in the docs, the types and `CHANGELOG.md`) in a minor release and
kept working until the next major.

## Covered

**The library API.** Everything exported from the package entry points in `package.json` (`hkaimcp`, `hkaimcp/oauth`,
`hkaimcp/notify`, `hkaimcp/mcp`, `hkaimcp/webhooks`, `hkaimcp/signing`, `hkaimcp/providers`, `hkaimcp/events`,
`hkaimcp/postgres`, `hkaimcp/check`): names, documented options, defaults, return shapes and error codes
(`HkaimcpError.code`). New options and exports may appear in minor releases.

**Store interfaces** (`OAuthStore`, `NotifyStore`). A minor release may add **optional** methods; the library keeps working
with stores that do not have them (as with `findCode`, `getReadPosition`, `getReader` and `claimDue` today). Making a method
required, or changing what an existing one must do, is a major change. `test/store-contract.test.ts` is the reference for
what a store must do.

**Stored data.** The tables the SQLite and PostgreSQL stores create (`oauth_*`, `notify_*`). A new version upgrades them
itself when it opens them (as the SQLite notify store added `dedupe`) and never needs a manual migration in a minor
release. Going back to an older version after an upgrade is not supported.

**What agents and other services see.** These do not change incompatibly within a major version, so agents that are already
connected keep working when a service upgrades:

- The OAuth server's endpoints and behaviour: `/.well-known/oauth-protected-resource…`, `/.well-known/oauth-authorization-server`,
  `/register`, `/authorize`, `/token`, `/revoke`, the metadata fields, OAuth error codes, token formats (`tokenPrefix`,
  `tokenFormats`), PKCE S256, refresh rotation.
- The MCP notification tools from `registerNotificationTools`: their names (`get_notification_webhook`,
  `set_notification_webhook`, `test_notification_webhook`, `remove_notification_webhook`, `prepare_grok_webhook`,
  `list_notification_webhook_failures`, `retry_notification_webhook_delivery`, `list_unread_activity`,
  `set_unread_activity_events`), their arguments and result fields, and `events/list`, `events/subscribe`,
  `events/unsubscribe`. New optional arguments, new result fields and new tools may appear in minor releases.
- Webhook wire formats: request bodies and headers per provider, the Grok signature (`X-Grokbot-Signature`),
  Standard Webhooks signatures, the MCP events verification challenge.
- `hkaimcp check`: its flags, exit codes (0, 1, 2), the JSON report shape and the check ids
  (`unauthenticated-401`, `www-authenticate`, `resource-metadata`, `resource-matches`, `as-metadata`, `issuer-matches`,
  `pkce-s256`, `response-type-code`, `endpoints`, `client-registration`, `client-id-metadata-documents`, `refresh-token`,
  `revocation`, `scopes`, `invalid-token-401`, `invalid-token-error`, `token-error`, `no-open-redirect`, `oauth-offered`,
  `register`, `register-rejects-http`, `pkce-required`, `authorize`, `mcp-initialize`, `tools-list`, `tool-names`,
  `tool-names-portable`, `tool-names-unique`, `tool-schemas`, `tool-descriptions`, `tool-read-only-hints`, `events-list`).
  New checks may be added in minor releases as `should` checks; a new `must` check is a major change.

**Runtime.** Node.js 22.13 or later. Dropping a Node.js version is a major change, except for versions Node.js itself no
longer supports.

## Not covered

- Anything not exported from an entry point (files under `dist/` reached by path, internal helpers).
- Human-readable text: `error_description` and log messages, the titles and details in `hkaimcp check` reports, and
  `NOTIFICATION_INSTRUCTIONS` and `pollRequest` wording. Match on codes and ids, not on text.
- The template (`template/`). It is a starting point you copy and own, not a dependency; it changes freely.
- Security fixes. If keeping a behaviour would leave users exposed, a patch or minor release may change it; the
  `CHANGELOG.md` entry says so.

## Upgrading

Install the new version from its GitHub Release URL (hkaimcp is not on npm), read `CHANGELOG.md` for the versions in
between, and run your tests and `hkaimcp check` against the upgraded service.
