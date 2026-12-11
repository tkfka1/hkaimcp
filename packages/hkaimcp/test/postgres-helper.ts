import { randomUUID } from 'node:crypto';
import { after } from 'node:test';
import pg from 'pg';

/**
 * A PostgreSQL pool for the store tests when HKAIMCP_TEST_POSTGRES is a connection string (CI sets one);
 * otherwise undefined and the PostgreSQL cases are left out. Each store gets its own schema.
 */
export const testPool = process.env.HKAIMCP_TEST_POSTGRES
  ? new pg.Pool({ connectionString: process.env.HKAIMCP_TEST_POSTGRES })
  : undefined;
if (testPool) after(() => testPool.end());

export const freshSchema = () => `hk_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
