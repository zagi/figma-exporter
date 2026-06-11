export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: number = 2,
  ) {
    super(message);
    this.name = "CliError";
  }
}

export class ApiError extends CliError {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number,
  ) {
    super(message, 1);
    this.name = "ApiError";
  }
}

export class AuthError extends CliError {
  constructor(message: string) {
    super(message, 3);
    this.name = "AuthError";
  }
}

export class CancelledError extends CliError {
  constructor(message = "cancelled") {
    super(message, 130);
    this.name = "CancelledError";
  }
}

/**
 * Thrown by discoverTree when refs were requested, at least one API call
 * failed, and zero files were reachable. Carries the individual warnings so
 * the command layer can display them before exiting.
 */
export class DiscoveryError extends CliError {
  constructor(
    message: string,
    readonly warnings: string[],
  ) {
    super(message, 2);
    this.name = "DiscoveryError";
  }
}

/**
 * Returns true when `e` represents a user or programmatic abort
 * (e.g. `AbortController.abort()`). Recurses into `.cause` because
 * `fetch()` wraps AbortErrors inside a new Error.
 *
 * Intentionally separate from `isTimeoutError`: user-abort means
 * "stop the run"; timeout is retryable.
 */
export function isAbortError(e: unknown): boolean {
  if (e instanceof Error) {
    if (e.name === "AbortError") return true;
    if (e.cause !== undefined) return isAbortError(e.cause);
  }
  return false;
}

/**
 * Returns true when `e` represents a timeout thrown by
 * `AbortSignal.timeout()` (name === "TimeoutError"). Recurses into
 * `.cause` for the same reason as `isAbortError`.
 *
 * Intentionally separate from `isAbortError`: timeouts are retryable.
 */
export function isTimeoutError(e: unknown): boolean {
  if (e instanceof Error) {
    if (e.name === "TimeoutError") return true;
    if (e.cause !== undefined) return isTimeoutError(e.cause);
  }
  return false;
}
