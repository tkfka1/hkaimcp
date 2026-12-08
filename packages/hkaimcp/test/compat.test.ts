/**
 * Byte-for-byte compatibility with kongroo-dot, which still has its own implementation.
 * (hkwallet's Python version matched too; hkwallet now uses this package.)
 * Runs only when HKAIMCP_KONGROO points at a kongroo-dot checkout; skipped otherwise.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { signGrokWebhook } from '../src/signing/index.ts';

const kongroo = process.env.HKAIMCP_KONGROO ?? '';
const body = JSON.stringify({ id: 'f0e1d2c3-0000-4000-8000-000000000001', type: 'dm', botId: 'bot:x', botHandle: '콩이' });
const timestamp = 1_765_000_000;

describe('kongroo-dot', { skip: !(kongroo && existsSync(join(kongroo, 'server/release-probe.mjs'))) && 'set HKAIMCP_KONGROO' }, () => {
  it('Grok digest matches grokWebhookDigest', async () => {
    const { grokWebhookDigest } = await import(pathToFileURL(join(kongroo, 'server/release-probe.mjs')).href);
    const secret = 'a'.repeat(64);
    const theirs = (grokWebhookDigest(secret, String(timestamp), Buffer.from(body)) as Buffer).toString('hex');
    assert.equal(signGrokWebhook(secret, body, timestamp), `t=${timestamp},v1=${theirs}`);
  });
});
