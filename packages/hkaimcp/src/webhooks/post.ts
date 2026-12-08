import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { HkaimcpError } from '../errors.ts';
import { type AddressPolicy, type Destination, isAllowedAddress, isPrivateAddress, parseCallbackUrl } from './address.ts';

export interface WebhookResponse {
  status: number;
  /** At most `maxResponseBytes` of the body, decoded as UTF-8. */
  body: string;
}

export type Lookup = (hostname: string) => Promise<Destination[]>;

/** Sends the request to an address that was already checked. Replace it in tests. */
export type Transport = (
  request: { url: URL; destination: Destination; body: string; headers: Record<string, string>; maxResponseBytes: number },
  signal: AbortSignal,
) => Promise<WebhookResponse>;

export interface PostOptions {
  policy?: AddressPolicy;
  /** Default 8000. */
  timeoutMs?: number;
  /** Default 4096. A larger response fails with `response_too_large`. */
  maxResponseBytes?: number;
  signal?: AbortSignal;
  lookup?: Lookup;
  transport?: Transport;
}

const systemLookup: Lookup = async (hostname) =>
  (await dnsLookup(hostname, { all: true })).map(({ address, family }) => ({ address, family: family === 6 ? 6 : 4 }));

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  let onAbort!: () => void;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    }),
  ]).finally(() => signal.removeEventListener('abort', onAbort));
}

/**
 * Resolve the URL's host once and check every address against the policy.
 * The request must then go to the returned address so DNS cannot change between check and use.
 */
export async function resolveDestination(
  url: URL,
  { policy = 'public', signal, lookup = systemLookup }: { policy?: AddressPolicy; signal?: AbortSignal; lookup?: Lookup } = {},
): Promise<Destination> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const literal = isIP(host);
  let addresses: Destination[];
  try {
    addresses = literal
      ? [{ address: host, family: literal === 6 ? 6 : 4 }]
      : await abortable(lookup(host), signal ?? new AbortController().signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new HkaimcpError('unresolvable', 'Webhook host could not be resolved', { cause: error });
  }
  const [first] = addresses;
  if (!first || !addresses.every((address) => isAllowedAddress(address, policy))) {
    throw new HkaimcpError('blocked_address', 'Webhooks cannot be sent to this network address');
  }
  if (url.protocol === 'http:' && !addresses.every(isPrivateAddress)) {
    throw new HkaimcpError('insecure_url', 'Webhooks outside a private network must use HTTPS');
  }
  return first;
}

export const nodeTransport: Transport = ({ url, destination, body, headers, maxResponseBytes }, signal) =>
  new Promise((resolve, reject) => {
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const outgoing = send(
      url,
      {
        method: 'POST',
        agent: false,
        signal,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers },
        lookup: (_hostname, options, done) => {
          if (options.all) done(null, [destination]);
          else done(null, destination.address, destination.family);
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let length = 0;
        response.on('data', (chunk: Buffer) => {
          length += chunk.length;
          if (length > maxResponseBytes) response.destroy(new HkaimcpError('response_too_large', 'Webhook response is too large'));
          else chunks.push(chunk);
        });
        response.once('error', reject);
        response.once('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    outgoing.once('error', reject);
    outgoing.end(body);
  });

/**
 * POST a JSON body to a webhook URL with an SSRF guard, pinned DNS, a timeout and a response size cap.
 * Throws `HkaimcpError` for a refused URL or address, `timeout` when the deadline passes,
 * and passes other network errors through. Any HTTP status is returned, not thrown.
 */
export async function postWebhook(
  url: string | URL,
  body: string,
  headers: Record<string, string>,
  { policy = 'public', timeoutMs = 8_000, maxResponseBytes = 4_096, signal, lookup, transport = nodeTransport }: PostOptions = {},
): Promise<WebhookResponse> {
  const target = parseCallbackUrl(typeof url === 'string' ? url : url.href, policy);
  // Not AbortSignal.timeout(): its timer is unref'd, so the promise could stay pending if nothing else keeps the process alive.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new DOMException('Webhook timed out', 'TimeoutError')), timeoutMs);
  const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  try {
    const destination = await resolveDestination(target, { policy, signal: combined, ...(lookup && { lookup }) });
    return await transport({ url: target, destination, body, headers, maxResponseBytes }, combined);
  } catch (error) {
    if (deadline.signal.aborted && !signal?.aborted) throw new HkaimcpError('timeout', 'Webhook did not answer in time', { cause: error });
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
