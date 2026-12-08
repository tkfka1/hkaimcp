import { BlockList, isIP } from 'node:net';
import { HkaimcpError } from '../errors.ts';

/**
 * Where a webhook may go.
 * - `public` (default): HTTPS to a hostname whose every address is public unicast. For hosted services.
 * - `local`: HTTP or HTTPS, private networks allowed, plain HTTP only inside private networks.
 *   Loopback, link-local and cloud metadata stay blocked. For apps that run on the user's own machine.
 */
export type AddressPolicy = 'public' | 'local';

export interface Destination {
  address: string;
  family: 4 | 6;
}

const always = new BlockList();
for (const [network, bits] of [
  ['0.0.0.0', 8],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  always.addSubnet(network, bits, 'ipv4');
always.addAddress('100.100.100.200', 'ipv4'); // Alibaba Cloud metadata
always.addAddress('168.63.129.16', 'ipv4'); // Azure platform endpoint (a public address)
for (const [network, bits] of [
  ['2001::', 23], // IETF special purpose, including Teredo
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4 embeds an IPv4 destination
  ['3fff::', 20], // documentation
  ['fd00:ec2::', 32], // AWS metadata
] as const)
  always.addSubnet(network, bits, 'ipv6');

const privateRanges = new BlockList();
privateRanges.addSubnet('10.0.0.0', 8, 'ipv4');
privateRanges.addSubnet('100.64.0.0', 10, 'ipv4');
privateRanges.addSubnet('172.16.0.0', 12, 'ipv4');
privateRanges.addSubnet('192.168.0.0', 16, 'ipv4');
privateRanges.addSubnet('fc00::', 7, 'ipv6');

const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

const type = (family: 4 | 6) => (family === 4 ? 'ipv4' : 'ipv6');

/** Whether a resolved address is private (RFC 1918, CGNAT, ULA). */
export function isPrivateAddress({ address, family }: Destination): boolean {
  return privateRanges.check(address, type(family));
}

/** Whether a webhook may be sent to this address under the policy. IPv4-mapped IPv6 is always refused. */
export function isAllowedAddress(destination: Destination, policy: AddressPolicy = 'public'): boolean {
  const { address, family } = destination;
  if (always.check(address, type(family))) return false;
  if (isPrivateAddress(destination)) return policy === 'local';
  return family === 4 || globalV6.check(address, 'ipv6');
}

/** Parse and check a callback URL before any network access. */
export function parseCallbackUrl(value: unknown, policy: AddressPolicy = 'public'): URL {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 2000) throw new HkaimcpError('invalid_url', 'Enter a webhook URL');
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new HkaimcpError('invalid_url', 'Enter a valid webhook URL');
  }
  if (url.username || url.password || url.hash || Buffer.byteLength(url.href) > 2000) {
    throw new HkaimcpError('invalid_url', 'Webhook URLs cannot contain credentials or a fragment');
  }
  if (policy === 'public') {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (url.protocol !== 'https:' || url.port || isIP(host) || !host.includes('.')) {
      throw new HkaimcpError('insecure_url', 'Enter a public HTTPS webhook URL without a port');
    }
  } else if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new HkaimcpError('invalid_url', 'Enter an HTTP or HTTPS webhook URL');
  }
  return url;
}
