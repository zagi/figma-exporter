import { isAbortError, isTimeoutError } from "../util/errors.js";

/** Total attempts for a retryable request (1 initial + 3 retries). */
export const MAX_ATTEMPTS = 4;
/** Upper bound on a single backoff delay, in milliseconds. */
export const MAX_BACKOFF_MS = 30_000;
/** Base unit for exponential backoff, in milliseconds. */
export const BASE_BACKOFF_MS = 1000;

/**
 * Sleep for `ms`, resolving early-and-rejecting if `signal` aborts mid-wait.
 *
 * Uses a plain `setTimeout` (patched by vitest fake timers) rather than
 * `AbortSignal.timeout` so the abort path and the elapsed path share one timer.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (onAbort && signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = signal
      ? () => {
          clearTimeout(timer);
          reject(signal.reason);
        }
      : undefined;
    if (signal && onAbort)
      signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Exponential backoff with FULL jitter:
 *   delay = random(0, min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2^attempt))
 *
 * `attempt` is 0-based (0 for the wait after the first failure). Full jitter
 * (rather than equal jitter) spreads retries evenly across the window to avoid
 * thundering-herd alignment.
 */
export function backoffDelay(attempt: number): number {
  const cap = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** attempt);
  return Math.random() * cap;
}

/**
 * Classify whether a thrown error from a fetch attempt is worth retrying.
 *
 * Retryable: network failures (fetch throws `TypeError`) and request timeouts
 * (`AbortSignal.timeout` → `TimeoutError`).
 *
 * NOT retryable: a user/programmatic abort (`AbortError`) must propagate
 * immediately so cancellation is honored — checked FIRST because an aborted
 * fetch can surface as a wrapped error whose cause is a TimeoutError.
 */
export function isRetryableError(err: unknown): boolean {
  if (isAbortError(err)) return false;
  if (isTimeoutError(err)) return true;
  // `fetch` reports network-layer failures as a TypeError.
  if (err instanceof TypeError) return true;
  return false;
}

/** Retryable HTTP status: any 5xx. (429 is handled separately via the limiter.) */
export function isRetryableStatus(status: number): boolean {
  return status >= 500 && status <= 599;
}
