import { resolve } from 'node:path';
import type { AddressPolicy } from 'hkaimcp';

export interface Config {
  /** Origin people and agents use, e.g. `https://notes.example.com`. */
  publicUrl: string;
  port: number;
  ownerPassword: string;
  dataDir: string;
  serviceName: string;
  webhookPolicy: AddressPolicy;
  /** Prefix of every token this service issues (`app_at_…`, `app_key_…`). Rename it for your service. */
  tokenPrefix: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const publicUrl = new URL(env.PUBLIC_URL ?? 'http://localhost:8787');
  if (publicUrl.pathname !== '/' || publicUrl.search) throw new Error('PUBLIC_URL must be an origin such as https://notes.example.com');
  const ownerPassword = env.OWNER_PASSWORD ?? '';
  if (ownerPassword.length < 12) throw new Error('Set OWNER_PASSWORD to at least 12 characters');
  const policy = env.WEBHOOK_POLICY ?? 'public';
  if (policy !== 'public' && policy !== 'local') throw new Error('WEBHOOK_POLICY must be public or local');
  return {
    publicUrl: publicUrl.origin,
    port: Number(env.PORT ?? 8787),
    ownerPassword,
    dataDir: resolve(env.DATA_DIR ?? './data'),
    serviceName: env.SERVICE_NAME ?? '내 MCP 서비스',
    webhookPolicy: policy,
    tokenPrefix: 'app',
  };
}
