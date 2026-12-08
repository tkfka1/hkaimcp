export type HkaimcpErrorCode =
  | 'invalid_url'
  | 'insecure_url'
  | 'blocked_address'
  | 'unresolvable'
  | 'invalid_secret'
  | 'response_too_large'
  | 'challenge_failed'
  | 'timeout';

/** Every error this package throws on purpose. `code` is stable; `message` is English and may change. */
export class HkaimcpError extends Error {
  override readonly name = 'HkaimcpError';
  readonly code: HkaimcpErrorCode;
  constructor(code: HkaimcpErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}
