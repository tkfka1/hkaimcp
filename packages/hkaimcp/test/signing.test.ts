import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { HkaimcpError } from '../src/errors.ts';
import {
  generateGrokSecret,
  generateWebhookSecret,
  parseWebhookSecret,
  signGrokWebhook,
  signStandardWebhook,
  verifyGrokWebhook,
  verifyStandardWebhook,
} from '../src/signing/index.ts';

const body = JSON.stringify({ id: 'evt_1', type: 'test', text: '안녕' });

describe('grok', () => {
  it('signs t.body with hex HMAC-SHA256', () => {
    const secret = 'k'.repeat(64);
    const header = signGrokWebhook(secret, body, 1_765_000_000);
    const expected = createHmac('sha256', secret).update(`1765000000.${body}`).digest('hex');
    assert.equal(header, `t=1765000000,v1=${expected}`);
  });

  it('verifies within tolerance, with old or new secret, and rejects tampering', () => {
    const secret = generateGrokSecret();
    assert.match(secret, /^[0-9a-f]{64}$/);
    const now = 1_765_000_000_000;
    const header = signGrokWebhook(secret, body, now / 1000);
    assert.equal(verifyGrokWebhook(header, body, secret, { now }), true);
    assert.equal(verifyGrokWebhook(header, body, ['other', secret], { now }), true);
    assert.equal(verifyGrokWebhook(header, Buffer.from(body), secret, { now }), true);
    assert.equal(verifyGrokWebhook(header, `${body} `, secret, { now }), false);
    assert.equal(verifyGrokWebhook(header, body, 'wrong', { now }), false);
    assert.equal(verifyGrokWebhook(header, body, secret, { now: now + 301_000 }), false);
    assert.equal(verifyGrokWebhook(undefined, body, secret, { now }), false);
    assert.equal(verifyGrokWebhook('t=1,v1=zz', body, secret, { now }), false);
  });
});

describe('standard webhooks', () => {
  it('accepts canonical whsec_ keys of 24 to 64 bytes only', () => {
    assert.equal(parseWebhookSecret(generateWebhookSecret()).length, 32);
    assert.equal(parseWebhookSecret(`whsec_${randomBytes(24).toString('base64')}`).length, 24);
    for (const bad of [
      'whsec_short',
      `whsec_${randomBytes(23).toString('base64')}`,
      `whsec_${randomBytes(65).toString('base64')}`,
      randomBytes(32).toString('base64'),
      `whsec_${randomBytes(32).toString('base64url')}-`,
    ]) {
      assert.throws(
        () => parseWebhookSecret(bad),
        (e: unknown) => e instanceof HkaimcpError && e.code === 'invalid_secret',
        bad,
      );
    }
  });

  it('signs with every secret and verifies with any of them', () => {
    const [current, previous] = [generateWebhookSecret(), generateWebhookSecret()];
    const now = 1_765_000_000_000;
    const headers = signStandardWebhook({ id: 'msg_1', body, secrets: [current, previous], timestamp: now / 1000 });
    assert.equal(headers['webhook-signature'].split(' ').length, 2);
    assert.equal(verifyStandardWebhook({ headers, body, secret: current, now }), true);
    assert.equal(verifyStandardWebhook({ headers, body, secret: previous, now }), true);
    assert.equal(verifyStandardWebhook({ headers, body, secret: generateWebhookSecret(), now }), false);
    assert.equal(verifyStandardWebhook({ headers, body: `${body}x`, secret: current, now }), false);
    assert.equal(verifyStandardWebhook({ headers, body, secret: current, now: now + 301_000 }), false);
    assert.equal(verifyStandardWebhook({ headers: { ...headers, 'webhook-id': 'msg_2' }, body, secret: current, now }), false);
  });
});
