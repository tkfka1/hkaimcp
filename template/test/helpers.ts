import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { nodeTransport, type Transport } from 'hkaimcp';
import { createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { openDatabase } from '../src/db.ts';

export const PASSWORD = 'correct horse battery staple';

/** Start the real app on a random port with an in-memory database. */
export async function startApp(
  post: { transport: Transport; lookup: () => Promise<{ address: string; family: 4 }[]> },
  options: { trustProxy?: boolean } = {},
) {
  const db = openDatabase(':memory:');
  let port = 0;
  const config = (): Config => ({
    publicUrl: `http://127.0.0.1:${port}`,
    port,
    ownerPassword: PASSWORD,
    dataDir: ':memory:',
    serviceName: '테스트 서비스',
    webhookPolicy: 'local',
    trustProxy: options.trustProxy ?? false,
    tokenPrefix: 'app',
  });
  // The port is only known after listening, and the app needs it for its URLs; bind first, then build.
  let built: ReturnType<typeof createApp> | undefined;
  const server = serve({
    fetch: (request, env) => (built as ReturnType<typeof createApp>).app.fetch(request, env),
    port: 0,
    hostname: '127.0.0.1',
  });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  port = (server.address() as AddressInfo).port;
  built = createApp(config(), db, { post: { policy: 'local', ...post } });
  const base = `http://127.0.0.1:${port}`;
  return {
    ...built,
    base,
    db,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export interface Received {
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/**
 * A local webhook receiver standing in for Grok, Paseo, Discord and dots.
 * The app's SSRF guard refuses loopback, so DNS "resolves" hooks.lan to a private address
 * and the transport pins the socket to this server.
 */
export async function startReceiver(respond: (hit: Received) => { status: number; body?: string } = () => ({ status: 200 })) {
  const hits: Received[] = [];
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const hit = { path: req.url ?? '/', headers: req.headers, body: Buffer.concat(chunks).toString() };
    hits.push(hit);
    const answer = respond(hit);
    res.writeHead(answer.status, { 'Content-Type': 'application/json' }).end(answer.body ?? '{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const transport: Transport = (request, signal) => nodeTransport({ ...request, destination: { address: '127.0.0.1', family: 4 } }, signal);
  return {
    hits,
    url: (path: string) => `http://hooks.lan:${port}${path}`,
    post: { transport, lookup: async () => [{ address: '192.168.77.7', family: 4 as const }] },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Sign in as the owner and return the session cookie. */
export async function login(base: string): Promise<string> {
  const response = await fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ password: PASSWORD, next: '/' }),
  });
  if (response.status !== 303) throw new Error(`login failed: ${response.status}`);
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}
