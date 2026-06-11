/**
 * Token-bucket rate gate for the Figma API.
 *
 * Design constraints (see phase 3 spec):
 *  - Continuous LAZY refill computed purely from `Date.now()` timestamps. There
 *    is NO recurring `setInterval`; instead each `acquire` (and each timer
 *    callback) recomputes how many tokens have accrued since the last sample.
 *    This is what lets the limiter behave deterministically under vitest fake
 *    timers, which patch `Date.now` + `setTimeout` but leave a real interval
 *    free-running. We only ever arm a single `setTimeout` for the soonest moment
 *    the queue head could be served.
 *  - FIFO: callers are served strictly in arrival order. A caller that could be
 *    served by an available token still waits behind an earlier caller that is
 *    blocked on `globalResumeAt` (e.g. after a 429), so ordering never inverts.
 *  - `globalResumeAt` is a hard floor on the next release time, used by `on429`
 *    to stall every queued + future acquire until the server's Retry-After (plus
 *    a safety pad) has elapsed.
 */

export interface Limiter {
  /**
   * Resolve once a token is available AND `Date.now() >= globalResumeAt`.
   * If `signal` is already aborted, or aborts while queued, the returned promise
   * rejects promptly with the signal's abort reason and the waiter is removed
   * from the queue (its token, if it had reserved one, is never consumed).
   */
  acquire(signal?: AbortSignal): Promise<void>;
  /**
   * React to an HTTP 429: stall ALL queued + future acquires until
   * `now + retryAfterMs + 1000`, empty the bucket, and permanently halve the
   * effective rpm (floored at 5) for the remainder of the run.
   */
  on429(retryAfterMs: number): void;
  /** Current effective requests-per-minute (mutated by `on429`). */
  readonly rpm: number;
}

interface Waiter {
  resolve: () => void;
  reject: (err: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export interface LimiterOptions {
  rpm?: number;
}

const DEFAULT_RPM = 10;
const BURST_CAPACITY = 5;
/** Extra pad added on top of Retry-After so we never re-fire a hair too early. */
const RETRY_AFTER_PAD_MS = 1000;
/** Permanent floor for rpm after repeated 429 halving. */
const RPM_FLOOR = 5;

export function createLimiter(opts: LimiterOptions = {}): Limiter {
  let rpm = opts.rpm ?? DEFAULT_RPM;

  // Bucket starts FULL so the first `BURST_CAPACITY` acquires resolve instantly.
  let tokens = BURST_CAPACITY;
  let lastRefill = Date.now();

  // Hard floor on the next release instant. 0 means "no stall".
  let globalResumeAt = 0;

  const queue: Waiter[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** Tokens accrued per millisecond at the current rpm. */
  function refillRatePerMs(): number {
    return rpm / 60_000;
  }

  /** Fold elapsed real time into the bucket (never above capacity). */
  function refill(now: number): void {
    const elapsed = now - lastRefill;
    if (elapsed <= 0) {
      // Clock went backwards (laptop sleep/NTP step). Advance lastRefill to the
      // current time so that a subsequent refill measured from `now` doesn't
      // stall token accrual until the clock catches up.
      lastRefill = Math.min(lastRefill, now);
      return;
    }
    tokens = Math.min(BURST_CAPACITY, tokens + elapsed * refillRatePerMs());
    lastRefill = now;
  }

  function clearTimer(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function removeWaiter(w: Waiter): void {
    const i = queue.indexOf(w);
    if (i !== -1) queue.splice(i, 1);
    if (w.onAbort && w.signal) w.signal.removeEventListener("abort", w.onAbort);
  }

  /**
   * Serve as many FIFO-head waiters as currently possible, then (if any remain)
   * arm a single timer for the soonest instant the new head could be served.
   */
  function pump(): void {
    const now = Date.now();
    refill(now);

    while (queue.length > 0) {
      const head = queue[0];
      if (head === undefined) break;

      // Hard stall: nobody is released before globalResumeAt.
      if (now < globalResumeAt) break;
      // Need a whole token to release.
      if (tokens < 1) break;

      tokens -= 1;
      queue.shift();
      if (head.onAbort && head.signal) {
        head.signal.removeEventListener("abort", head.onAbort);
      }
      head.resolve();
    }

    clearTimer();
    if (queue.length === 0) return;

    // Compute the soonest moment the (new) head could be released.
    const waitForResume = Math.max(0, globalResumeAt - now);
    let waitForToken = 0;
    if (tokens < 1) {
      const deficit = 1 - tokens;
      waitForToken = Math.ceil(deficit / refillRatePerMs());
    }
    // Always wait at least 1ms so the timer actually fires in the future.
    const delay = Math.max(1, waitForResume, waitForToken);
    timer = setTimeout(pump, delay);
  }

  function acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason);
    }

    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal };

      if (signal) {
        const onAbort = () => {
          removeWaiter(waiter);
          reject(signal.reason);
          // A waiter dropping out may unblock nothing, but re-pump so any armed
          // timer is recomputed against the shortened queue.
          pump();
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }

      queue.push(waiter);
      pump();
    });
  }

  function on429(retryAfterMs: number): void {
    const now = Date.now();
    globalResumeAt = now + retryAfterMs + RETRY_AFTER_PAD_MS;
    // Drain the bucket: a 429 means we were already over budget.
    tokens = 0;
    lastRefill = now;
    // Permanently slow down for the rest of the run.
    rpm = Math.max(RPM_FLOOR, Math.floor(rpm / 2));
    // Re-arm the timer against the new resume floor.
    pump();
  }

  return {
    acquire,
    on429,
    get rpm() {
      return rpm;
    },
  };
}
