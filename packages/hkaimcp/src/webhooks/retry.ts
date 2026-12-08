/** What to do after one delivery attempt. */
export type DeliveryOutcome = 'delivered' | 'retry' | 'failed';

export interface RetryPolicy {
  /** Wait before attempt n+1 is `delaysMs[n-1]`; the last value repeats. */
  delaysMs: readonly number[];
  maxAttempts: number;
  /** Statuses that will not get better by retrying. */
  permanent: ReadonlySet<number>;
}

/** Matches kongroo-dot: 8 attempts, and 400/401/403/404/410/413 stop at once. */
export const defaultRetryPolicy: RetryPolicy = {
  delaysMs: [15_000, 60_000, 5 * 60_000, 30 * 60_000],
  maxAttempts: 8,
  permanent: new Set([400, 401, 403, 404, 410, 413]),
};

/**
 * Classify an attempt. `status` is the HTTP status, or 0 when the request failed before a response.
 * `attempts` counts this attempt.
 */
export function deliveryOutcome(status: number, attempts: number, policy: RetryPolicy = defaultRetryPolicy): DeliveryOutcome {
  if (status >= 200 && status < 300) return 'delivered';
  if (policy.permanent.has(status) || attempts >= policy.maxAttempts) return 'failed';
  return 'retry';
}

/** Milliseconds to wait after `attempts` failed attempts. */
export function retryDelay(attempts: number, policy: RetryPolicy = defaultRetryPolicy): number {
  const { delaysMs } = policy;
  return delaysMs[Math.min(Math.max(attempts, 1), delaysMs.length) - 1] ?? 0;
}
