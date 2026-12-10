/** Times are Unix seconds. Hashes are SHA-256 hex of the token. */

export interface OAuthClient {
  id: string;
  /** Null for public clients (`token_endpoint_auth_method: none`). */
  secretHash: string | null;
  name: string | null;
  redirectUris: string[];
  authMethod: 'none' | 'client_secret_post' | 'client_secret_basic';
  scope: string | null;
  issuedAt: number;
  /** The registration request, kept for display and debugging. */
  metadata: Record<string, unknown>;
}

export interface PendingAuthorization {
  id: string;
  clientId: string;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  scopes: string[];
  resource: string;
  expiresAt: number;
  /** Set when the person approves; the code can then be exchanged once. */
  codeHash: string | null;
  subject: string | null;
  grantedScopes: string[] | null;
  extra: Record<string, unknown> | null;
}

export interface Grant {
  id: string;
  clientId: string;
  clientName: string | null;
  redirectLabel: string;
  subject: string;
  scopes: string[];
  resource: string;
  accessHash: string;
  accessExpiresAt: number;
  refreshHash: string;
  refreshExpiresAt: number;
  createdAt: number;
  extra: Record<string, unknown> | null;
}

export type TokenUpdate = Pick<Grant, 'accessHash' | 'accessExpiresAt' | 'refreshHash' | 'refreshExpiresAt'>;

type MaybePromise<T> = T | Promise<T>;

/**
 * Persistence for the authorization server. Methods may be sync or async.
 * `consumeCode` and `rotateRefresh` must be atomic: two concurrent calls with the same input may not both succeed.
 */
export interface OAuthStore {
  getClient(id: string): MaybePromise<OAuthClient | undefined>;
  /** Insert, or replace the client with the same id (a client ID metadata document is saved again when it is fetched again). */
  saveClient(client: OAuthClient): MaybePromise<void>;

  savePending(pending: PendingAuthorization): MaybePromise<void>;
  getPending(id: string): MaybePromise<PendingAuthorization | undefined>;
  /** Store the approval. Returns false if the request is gone or already approved. */
  approvePending(
    id: string,
    approval: Pick<PendingAuthorization, 'codeHash' | 'subject' | 'grantedScopes' | 'extra' | 'expiresAt'>,
  ): MaybePromise<boolean>;
  /**
   * Optional: the approved request with this code hash, without removing it. With it, a wrong PKCE verifier,
   * client or redirect is refused before the code is used up.
   */
  findCode?(codeHash: string): MaybePromise<PendingAuthorization | undefined>;
  /** Remove and return the approved request with this code hash. */
  consumeCode(codeHash: string): MaybePromise<PendingAuthorization | undefined>;
  deletePending(id: string): MaybePromise<void>;

  saveGrant(grant: Grant): MaybePromise<void>;
  findGrantByAccess(accessHash: string): MaybePromise<Grant | undefined>;
  findGrantByRefresh(refreshHash: string): MaybePromise<Grant | undefined>;
  /** Replace the tokens only if the grant still has `previousRefreshHash`. Returns whether it did. */
  rotateRefresh(grantId: string, previousRefreshHash: string, next: TokenUpdate): MaybePromise<boolean>;
  listGrants(subject: string): MaybePromise<Grant[]>;
  deleteGrant(id: string): MaybePromise<void>;
  /** Drop expired requests and grants. */
  purge(now: number): MaybePromise<void>;
}

/** In-memory store for tests and demos. Data is lost on restart. */
export function memoryStore(): OAuthStore {
  const clients = new Map<string, OAuthClient>();
  const pending = new Map<string, PendingAuthorization>();
  const grants = new Map<string, Grant>();
  const copy = <T>(value: T | undefined): T | undefined => (value ? structuredClone(value) : undefined);
  return {
    getClient: (id) => copy(clients.get(id)),
    saveClient: (client) => void clients.set(client.id, structuredClone(client)),
    savePending: (request) => void pending.set(request.id, structuredClone(request)),
    getPending: (id) => copy(pending.get(id)),
    approvePending(id, approval) {
      const request = pending.get(id);
      if (!request || request.codeHash) return false;
      pending.set(id, { ...request, ...structuredClone(approval) });
      return true;
    },
    findCode: (codeHash) => copy([...pending.values()].find((request) => request.codeHash === codeHash)),
    consumeCode(codeHash) {
      for (const [id, request] of pending) {
        if (request.codeHash === codeHash) {
          pending.delete(id);
          return request;
        }
      }
      return undefined;
    },
    deletePending: (id) => void pending.delete(id),
    saveGrant: (grant) => void grants.set(grant.id, structuredClone(grant)),
    findGrantByAccess: (hash) => copy([...grants.values()].find((grant) => grant.accessHash === hash)),
    findGrantByRefresh: (hash) => copy([...grants.values()].find((grant) => grant.refreshHash === hash)),
    rotateRefresh(id, previous, next) {
      const grant = grants.get(id);
      if (!grant || grant.refreshHash !== previous) return false;
      grants.set(id, { ...grant, ...next });
      return true;
    },
    listGrants: (subject) => [...grants.values()].filter((grant) => grant.subject === subject).map((grant) => structuredClone(grant)),
    deleteGrant: (id) => void grants.delete(id),
    purge(now) {
      for (const [id, request] of pending) if (request.expiresAt <= now) pending.delete(id);
      for (const [id, grant] of grants) if (grant.refreshExpiresAt <= now) grants.delete(id);
    },
  };
}
