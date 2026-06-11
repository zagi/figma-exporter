import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApi } from "../src/api/client.js";
import { createLimiter } from "../src/api/limiter.js";
import {
  backoffDelay,
  isRetryableError,
  isRetryableStatus,
  MAX_ATTEMPTS,
  MAX_BACKOFF_MS,
  sleep,
} from "../src/api/retry.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------
describe("retry helpers", () => {
  it("backoffDelay stays within [0, cap] and cap is bounded by MAX_BACKOFF_MS", () => {
    const spy = vi.spyOn(Math, "random");
    for (let attempt = 0; attempt < 10; attempt++) {
      spy.mockReturnValueOnce(1); // max of the window
      const d = backoffDelay(attempt);
      const cap = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt);
      expect(d).toBeLessThanOrEqual(cap);
      expect(d).toBeLessThanOrEqual(MAX_BACKOFF_MS);
      expect(d).toBeGreaterThanOrEqual(0);
    }
  });

  it("backoffDelay returns 0 when random is 0", () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    expect(backoffDelay(5)).toBe(0);
  });

  it("isRetryableStatus is true only for 5xx", () => {
    expect(isRetryableStatus(500)).toBe(true);
    expect(isRetryableStatus(503)).toBe(true);
    expect(isRetryableStatus(599)).toBe(true);
    expect(isRetryableStatus(404)).toBe(false);
    expect(isRetryableStatus(429)).toBe(false);
    expect(isRetryableStatus(200)).toBe(false);
  });

  it("isRetryableError: TypeError yes, TimeoutError yes, AbortError no", () => {
    expect(isRetryableError(new TypeError("network"))).toBe(true);

    const timeout = new Error("timed out");
    timeout.name = "TimeoutError";
    expect(isRetryableError(timeout)).toBe(true);

    const abort = new Error("aborted");
    abort.name = "AbortError";
    expect(isRetryableError(abort)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// sleep
// ---------------------------------------------------------------------------
describe("sleep", () => {
  it("resolves after the given delay", async () => {
    const probe = { done: false };
    void sleep(1000).then(() => {
      probe.done = true;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(probe.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(probe.done).toBe(true);
  });

  it("rejects immediately if the signal is already aborted", async () => {
    const ac = new AbortController();
    ac.abort(new Error("pre-aborted"));
    await expect(sleep(1000, ac.signal)).rejects.toThrow("pre-aborted");
  });

  it("rejects mid-wait when the signal aborts", async () => {
    const ac = new AbortController();
    const probe = { done: false, error: undefined as unknown };
    void sleep(5000, ac.signal).then(
      () => {
        probe.done = true;
      },
      (e) => {
        probe.error = e;
      },
    );
    await vi.advanceTimersByTimeAsync(2000);
    expect(probe.done).toBe(false);
    ac.abort(new Error("interrupted"));
    await vi.advanceTimersByTimeAsync(0);
    expect(probe.done).toBe(false);
    expect((probe.error as Error).message).toBe("interrupted");
  });
});

// ---------------------------------------------------------------------------
// Retry policy via the client (injected fetch + high-rpm limiter)
// ---------------------------------------------------------------------------

/** A JSON 200 Response. */
function jsonOk(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
/** A status-only Response (used for 4xx/5xx). */
function status(code: number): Response {
  return new Response(JSON.stringify({ err: String(code) }), {
    status: code,
    headers: { "content-type": "application/json" },
  });
}

/** Build a client whose fetch returns/throws from a scripted queue. */
function clientWithFetch(steps: Array<() => Promise<Response>>) {
  let i = 0;
  const fetchImpl: typeof fetch = () => {
    const step = steps[i] ?? steps[steps.length - 1];
    i += 1;
    if (step === undefined) return Promise.reject(new Error("no step"));
    return step();
  };
  const api = createApi({
    token: "test-token-123456",
    baseUrl: "http://mock.local",
    limiter: createLimiter({ rpm: 100000 }),
    fetchImpl,
  });
  return { api, fetchImpl, calls: () => i };
}

/** Drive a promise to settlement while flushing fake timers (for backoff). */
async function settle<T>(
  p: Promise<T>,
): Promise<{ value?: T; error?: unknown }> {
  const out: { value?: T; error?: unknown } = {};
  const wrapped = p.then(
    (v) => {
      out.value = v;
    },
    (e) => {
      out.error = e;
    },
  );
  // Advance generously past any full-jitter backoff (cap 30s * a few attempts).
  await vi.advanceTimersByTimeAsync(MAX_BACKOFF_MS * (MAX_ATTEMPTS + 1));
  await wrapped;
  return out;
}

describe("client retry policy", () => {
  it("gives up after MAX_ATTEMPTS on persistent 500 and throws ApiError", async () => {
    const { api, calls } = clientWithFetch([
      () => Promise.resolve(status(500)),
    ]);
    const out = await settle(api.getMe());
    expect(out.error).toMatchObject({ name: "ApiError", status: 500 });
    expect(calls()).toBe(MAX_ATTEMPTS);
  });

  it("retries a 502 then succeeds", async () => {
    const { api, calls } = clientWithFetch([
      () => Promise.resolve(status(502)),
      () =>
        Promise.resolve(
          jsonOk({ id: "u", handle: "h", img_url: "x", email: "e" }),
        ),
    ]);
    const out = await settle(api.getMe());
    expect(out.error).toBeUndefined();
    expect(out.value).toMatchObject({ handle: "h" });
    expect(calls()).toBe(2);
  });

  it("does NOT retry a 403 and throws AuthError", async () => {
    const { api, calls } = clientWithFetch([
      () => Promise.resolve(status(403)),
    ]);
    const out = await settle(api.getMe());
    expect(out.error).toMatchObject({ name: "AuthError" });
    expect(calls()).toBe(1);
  });

  it("retries a network TypeError then succeeds", async () => {
    const { api, calls } = clientWithFetch([
      () => Promise.reject(new TypeError("fetch failed")),
      () =>
        Promise.resolve(
          jsonOk({ id: "u", handle: "h", img_url: "x", email: "e" }),
        ),
    ]);
    const out = await settle(api.getMe());
    expect(out.error).toBeUndefined();
    expect(calls()).toBe(2);
  });

  it("does NOT retry an AbortError and propagates it", async () => {
    const abort = new Error("aborted");
    abort.name = "AbortError";
    const { api, calls } = clientWithFetch([() => Promise.reject(abort)]);
    const out = await settle(api.getMe());
    expect((out.error as Error).name).toBe("AbortError");
    expect(calls()).toBe(1);
  });

  it("retries a TimeoutError (from a slow headers phase)", async () => {
    const timeout = new Error("timed out");
    timeout.name = "TimeoutError";
    const { api, calls } = clientWithFetch([
      () => Promise.reject(timeout),
      () =>
        Promise.resolve(
          jsonOk({ id: "u", handle: "h", img_url: "x", email: "e" }),
        ),
    ]);
    const out = await settle(api.getMe());
    expect(out.error).toBeUndefined();
    expect(calls()).toBe(2);
  });

  it("aborting the caller signal mid-backoff stops retries", async () => {
    const ac = new AbortController();
    let i = 0;
    const fetchImpl: typeof fetch = () => {
      i += 1;
      return Promise.resolve(status(500)); // always retryable → backoff sleep
    };
    const api = createApi({
      token: "test-token-123456",
      baseUrl: "http://mock.local",
      limiter: createLimiter({ rpm: 100000 }),
      signal: ac.signal,
      fetchImpl,
    });

    const out: { error?: unknown } = {};
    const p = api.getMe().then(
      () => {},
      (e) => {
        out.error = e;
      },
    );
    // Let the first attempt happen and enter the backoff sleep.
    await vi.advanceTimersByTimeAsync(0);
    ac.abort(new Error("user abort"));
    await vi.advanceTimersByTimeAsync(0);
    await p;
    expect((out.error as Error).message).toBe("user abort");
    // Stopped early — far fewer than the full attempt budget worth of fetches.
    expect(i).toBeLessThan(MAX_ATTEMPTS);
  });

  it("non-JSON 200 twice → ApiError(200) with the redacted body snippet (F22)", async () => {
    const html = "<html>service unavailable for token abc</html>";
    const { api, calls } = clientWithFetch([
      () =>
        Promise.resolve(
          new Response(html, {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
        ),
    ]);
    const out = await settle(api.getMe());
    expect(out.error).toMatchObject({ name: "ApiError", status: 200 });
    expect((out.error as Error).message).toContain("non-JSON");
    // Only the initial attempt + one retry (cap), not the full budget.
    expect(calls()).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// F4 (mechanism 1): the HEADERS timeout (time-to-first-byte) actually FIRES.
//
// The client composes `AbortSignal.timeout(headersTimeoutMs)` into every fetch
// signal. We prove that wiring is live by handing fetch a signal-aware stub that
// NEVER settles on its own — the ONLY thing that can unstick it is the client's
// own internal timeout aborting the request. Real timers, tiny window. If the
// timeout were not wired, these would hang and the test would time out.
// ---------------------------------------------------------------------------
describe("headers timeout (F4 mechanism 1)", () => {
  beforeEach(() => {
    // AbortSignal.timeout uses Node's internal timer; drive it with real time.
    vi.useRealTimers();
    // Neutralise the inter-attempt backoff (full-jitter sleep) so the test's
    // wall-clock is governed only by the tiny headers timeout, not by up to ~7s
    // of real-time backoff — which would make it flaky under full-suite load.
    vi.spyOn(Math, "random").mockReturnValue(0);
  });

  /** A fetch that resolves only if `signal` aborts (rejecting with its reason). */
  const stallUntilAbort: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      const signal = (init as RequestInit | undefined)?.signal;
      if (!signal) {
        reject(new Error("no signal passed to fetch"));
        return;
      }
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
    });

  it("aborts a stalled headers phase with a TimeoutError after headersTimeoutMs", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = (input, init) => {
      calls += 1;
      return stallUntilAbort(input, init);
    };
    const api = createApi({
      token: "test-token-123456",
      baseUrl: "http://mock.local",
      limiter: createLimiter({ rpm: 100000 }),
      fetchImpl,
      headersTimeoutMs: 25,
    });

    const err = await api.getMe().then(
      () => undefined,
      (e: unknown) => e,
    );
    // The internal AbortSignal.timeout fired and aborted the fetch.
    expect((err as Error).name).toBe("TimeoutError");
    // It was retried up to the budget (each attempt re-arms a fresh timeout).
    expect(calls).toBe(MAX_ATTEMPTS);
  });

  it("retries past a single slow headers phase and then succeeds", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = (input, init) => {
      calls += 1;
      if (calls === 1) return stallUntilAbort(input, init); // times out
      return Promise.resolve(
        new Response(
          JSON.stringify({ id: "u", handle: "h", img_url: "x", email: "e" }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    };
    const api = createApi({
      token: "test-token-123456",
      baseUrl: "http://mock.local",
      limiter: createLimiter({ rpm: 100000 }),
      fetchImpl,
      headersTimeoutMs: 25,
    });

    const me = await api.getMe();
    expect(me).toMatchObject({ handle: "h" });
    expect(calls).toBe(2);
  });
});
