# Security

Please report vulnerabilities privately through GitHub's **Report a vulnerability** (Security → Advisories) on this repository. Do not open a public issue.

## What this package defends against

- **SSRF through webhook URLs.** `postWebhook` resolves the host once, refuses if _any_ address is loopback, link-local, private (under the `public` policy), multicast, reserved, IPv4-mapped IPv6, 6to4/Teredo, or a known cloud metadata endpoint, then connects to the checked address only.
- **Forged or replayed deliveries.** Grok and Standard Webhooks signatures use HMAC-SHA256 with a timestamp; verifiers compare in constant time and reject timestamps more than 5 minutes off by default.
- **Unowned callbacks.** MCP events subscriptions must echo a signed challenge before they are saved.

## What it does not do

- Store secrets. Your service decides how to store webhook secrets; they must be readable to sign, so protect the database.
- Rate-limit or queue. Use `deliveryOutcome` and `retryDelay` with your own queue.
- Deduplicate on the receiving side. Every delivery carries an `Idempotency-Key` or `webhook-id`; receivers should use it.
