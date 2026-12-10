import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { HkaimcpError, type HkaimcpErrorCode } from '../src/errors.ts';
import {
  defaultRetryPolicy,
  deliveryOutcome,
  getUrl,
  isAllowedAddress,
  type Lookup,
  nodeTransport,
  parseCallbackUrl,
  postWebhook,
  retryDelay,
  type Transport,
} from '../src/webhooks/index.ts';

const code = (expected: HkaimcpErrorCode) => (error: unknown) => error instanceof HkaimcpError && error.code === expected;
const v4 = (address: string) => ({ address, family: 4 as const });
const v6 = (address: string) => ({ address, family: 6 as const });
const resolvesTo =
  (...addresses: { address: string; family: 4 | 6 }[]): Lookup =>
  async () =>
    addresses;
const ok: Transport = async () => ({ status: 204, body: '' });

describe('parseCallbackUrl', () => {
  it('public: HTTPS hostname only', () => {
    assert.equal(parseCallbackUrl(' https://hooks.example.com/a?b=1 ').href, 'https://hooks.example.com/a?b=1');
    for (const bad of [
      'http://hooks.example.com',
      'https://1.2.3.4/x',
      'https://[2606:4700::1]/x',
      'https://hooks.example.com:8443/',
      'https://localhost/x',
    ]) {
      assert.throws(() => parseCallbackUrl(bad), code('insecure_url'), bad);
    }
    for (const bad of [
      'https://u:p@hooks.example.com',
      'https://hooks.example.com/#x',
      'not a url',
      42,
      `https://e.com/${'a'.repeat(2000)}`,
    ]) {
      assert.throws(() => parseCallbackUrl(bad), code('invalid_url'), String(bad));
    }
  });

  it('local: HTTP, IP literals and ports allowed', () => {
    assert.equal(parseCallbackUrl('http://192.168.0.10:8080/hook', 'local').port, '8080');
    assert.throws(() => parseCallbackUrl('ftp://nas.local/x', 'local'), code('invalid_url'));
  });
});

describe('isAllowedAddress', () => {
  const table: [string, { address: string; family: 4 | 6 }, boolean, boolean][] = [
    // name, address, public, local
    ['public v4', v4('93.184.215.14'), true, true],
    ['public v6', v6('2606:4700::6810:84e5'), true, true],
    ['loopback', v4('127.0.0.1'), false, false],
    ['loopback v6', v6('::1'), false, false],
    ['unspecified', v4('0.0.0.0'), false, false],
    ['link-local / IMDS', v4('169.254.169.254'), false, false],
    ['link-local v6', v6('fe80::1'), false, false],
    ['private 10/8', v4('10.1.2.3'), false, true],
    ['private 172.16/12', v4('172.20.0.1'), false, true],
    ['private 192.168/16', v4('192.168.1.1'), false, true],
    ['CGNAT / Tailscale', v4('100.101.102.103'), false, true],
    ['ULA', v6('fd12:3456::1'), false, true],
    ['Alibaba metadata', v4('100.100.100.200'), false, false],
    ['Azure platform', v4('168.63.129.16'), false, false],
    ['AWS metadata v6', v6('fd00:ec2::254'), false, false],
    ['multicast', v4('224.0.0.1'), false, false],
    ['broadcast', v4('255.255.255.255'), false, false],
    ['benchmark', v4('198.18.0.1'), false, false],
    ['TEST-NET-3', v4('203.0.113.9'), false, false],
    ['6to4', v6('2002:7f00:1::1'), false, false],
    ['Teredo', v6('2001:0:4136:e378::1'), false, false],
    ['documentation v6', v6('2001:db8::1'), false, false],
    ['IPv4-mapped loopback', v6('::ffff:127.0.0.1'), false, false],
    ['IPv4-mapped public', v6('::ffff:93.184.215.14'), false, false],
  ];
  for (const [name, address, pub, local] of table) {
    it(name, () => {
      assert.equal(isAllowedAddress(address, 'public'), pub, 'public');
      assert.equal(isAllowedAddress(address, 'local'), local, 'local');
    });
  }
});

describe('postWebhook guard', () => {
  it('refuses when any resolved address is blocked (DNS rebinding with mixed answers)', async () => {
    await assert.rejects(
      postWebhook('https://hooks.example.com/x', '{}', {}, { lookup: resolvesTo(v4('93.184.215.14'), v4('10.0.0.1')), transport: ok }),
      code('blocked_address'),
    );
  });

  it('local policy: plain HTTP only when every address is private', async () => {
    const opts = { policy: 'local' as const, transport: ok };
    assert.equal((await postWebhook('http://nas.lan/x', '{}', {}, { ...opts, lookup: resolvesTo(v4('192.168.0.5')) })).status, 204);
    await assert.rejects(
      postWebhook('http://hooks.example.com/x', '{}', {}, { ...opts, lookup: resolvesTo(v4('93.184.215.14')) }),
      code('insecure_url'),
    );
    await assert.rejects(postWebhook('http://127.0.0.1:9/x', '{}', {}, opts), code('blocked_address'));
  });

  it('reports DNS failures and timeouts with their own codes', async () => {
    await assert.rejects(
      postWebhook('https://nx.example.com/x', '{}', {}, { lookup: () => Promise.reject(new Error('ENOTFOUND')), transport: ok }),
      code('unresolvable'),
    );
    await assert.rejects(
      postWebhook('https://slow.example.com/x', '{}', {}, { lookup: () => new Promise(() => {}), transport: ok, timeoutMs: 50 }),
      code('timeout'),
    );
    const slow: Transport = (_req, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    await assert.rejects(
      postWebhook('https://slow.example.com/x', '{}', {}, { lookup: resolvesTo(v4('93.184.215.14')), transport: slow, timeoutMs: 50 }),
      code('timeout'),
    );
  });

  it('hands the checked address to the transport', async () => {
    let seen: unknown;
    await postWebhook(
      'https://hooks.example.com/x',
      '{"a":1}',
      { 'X-A': '1' },
      {
        lookup: resolvesTo(v4('93.184.215.14')),
        transport: async (req) => {
          seen = { host: req.url.hostname, destination: req.destination, body: req.body, headers: req.headers };
          return { status: 200, body: '' };
        },
      },
    );
    assert.deepEqual(seen, { host: 'hooks.example.com', destination: v4('93.184.215.14'), body: '{"a":1}', headers: { 'X-A': '1' } });
  });
});

describe('nodeTransport over real HTTP', () => {
  let port = 0;
  let last: { headers: IncomingMessage['headers']; body: string; host: string | undefined; method: string | undefined } | undefined;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    last = { headers: req.headers, body: Buffer.concat(chunks).toString(), host: req.headers.host, method: req.method };
    if (req.url === '/big') res.end('x'.repeat(10_000));
    else if (req.url === '/doc') res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=60' }).end('{"a":1}');
    else res.writeHead(202).end('ok');
  });
  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  // The guard refuses 127.0.0.1, so pretend DNS said a private address and pin the socket to loopback.
  const pinned: Transport = (req, signal) => nodeTransport({ ...req, destination: v4('127.0.0.1') }, signal);

  it('posts JSON with headers, using the URL host for Host and the pinned address for the socket', async () => {
    const response = await postWebhook(
      `http://nas.lan:${port}/hook`,
      '{"hello":"세계"}',
      { 'Idempotency-Key': 'evt_1' },
      {
        policy: 'local',
        lookup: resolvesTo(v4('192.168.0.5')),
        transport: pinned,
      },
    );
    assert.deepEqual([response.status, response.body], [202, 'ok']);
    assert.equal(last?.method, 'POST');
    assert.equal(last?.body, '{"hello":"세계"}');
    assert.equal(last?.headers['content-type'], 'application/json');
    assert.equal(last?.headers['idempotency-key'], 'evt_1');
    assert.equal(last?.host, `nas.lan:${port}`);
  });

  it('GETs with no body and returns the response headers (getUrl)', async () => {
    const response = await getUrl(
      `http://nas.lan:${port}/doc`,
      { Accept: 'application/json' },
      {
        policy: 'local',
        lookup: resolvesTo(v4('192.168.0.5')),
        transport: pinned,
      },
    );
    assert.deepEqual([response.status, response.body, response.headers?.['cache-control']], [200, '{"a":1}', 'max-age=60']);
    assert.equal(last?.method, 'GET');
    assert.equal(last?.body, '');
    assert.equal(last?.headers['content-type'], undefined);
    assert.equal(last?.headers.accept, 'application/json');
    await assert.rejects(getUrl('https://10.0.0.1/doc', {}, { transport: pinned }), code('insecure_url'));
    await assert.rejects(
      getUrl('https://intranet.example/doc', {}, { lookup: resolvesTo(v4('10.0.0.1')), transport: pinned }),
      code('blocked_address'),
    );
  });

  it('fails when the response is larger than the cap', async () => {
    await assert.rejects(
      postWebhook(`http://nas.lan:${port}/big`, '{}', {}, { policy: 'local', lookup: resolvesTo(v4('192.168.0.5')), transport: pinned }),
      code('response_too_large'),
    );
  });
});

describe('retry', () => {
  it('classifies statuses', () => {
    assert.equal(deliveryOutcome(200, 1), 'delivered');
    assert.equal(deliveryOutcome(204, 8), 'delivered');
    assert.equal(deliveryOutcome(500, 1), 'retry');
    assert.equal(deliveryOutcome(0, 7), 'retry');
    assert.equal(deliveryOutcome(500, 8), 'failed');
    for (const status of defaultRetryPolicy.permanent) assert.equal(deliveryOutcome(status, 1), 'failed', String(status));
    assert.equal(deliveryOutcome(429, 1), 'retry');
  });

  it('backs off and repeats the last delay', () => {
    assert.deepEqual(
      [0, 1, 2, 3, 4, 7].map((n) => retryDelay(n)),
      [15_000, 15_000, 60_000, 300_000, 1_800_000, 1_800_000],
    );
  });
});
