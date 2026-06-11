import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLimiter } from "../src/api/limiter.js";

// All limiter tests run under fake timers: the limiter computes refill purely
// from Date.now() + a single setTimeout, both of which vitest patches.
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Resolve-tracking wrapper: returns a probe whose `.done` flips on resolve. */
function track(p: Promise<void>): { done: boolean; error: unknown } {
  const probe = { done: false, error: undefined as unknown };
  p.then(
    () => {
      probe.done = true;
    },
    (e) => {
      probe.error = e;
    },
  );
  return probe;
}

describe("createLimiter — burst", () => {
  it("resolves the first 5 acquires immediately (full bucket)", async () => {
    const limiter = createLimiter({ rpm: 10 });
    const probes = Array.from({ length: 5 }, () => track(limiter.acquire()));

    await vi.advanceTimersByTimeAsync(0);
    for (const p of probes) expect(p.done).toBe(true);
  });

  it("makes the 6th acquire wait ~6s at rpm 10", async () => {
    const limiter = createLimiter({ rpm: 10 });
    for (let i = 0; i < 5; i++) void limiter.acquire();
    const sixth = track(limiter.acquire());

    await vi.advanceTimersByTimeAsync(0);
    expect(sixth.done).toBe(false);

    // Just before 6s: still blocked.
    await vi.advanceTimersByTimeAsync(5999);
    expect(sixth.done).toBe(false);

    // At 6s: a token has accrued.
    await vi.advanceTimersByTimeAsync(1);
    expect(sixth.done).toBe(true);
  });
});

describe("createLimiter — steady-state spacing", () => {
  it("spaces tokens 6s apart after the burst at rpm 10", async () => {
    const limiter = createLimiter({ rpm: 10 });
    // Drain the burst.
    for (let i = 0; i < 5; i++) void limiter.acquire();

    const a = track(limiter.acquire());
    const b = track(limiter.acquire());
    const c = track(limiter.acquire());

    await vi.advanceTimersByTimeAsync(6000);
    expect(a.done).toBe(true);
    expect(b.done).toBe(false);

    await vi.advanceTimersByTimeAsync(6000);
    expect(b.done).toBe(true);
    expect(c.done).toBe(false);

    await vi.advanceTimersByTimeAsync(6000);
    expect(c.done).toBe(true);
  });
});

describe("createLimiter — FIFO ordering", () => {
  it("resolves queued acquires strictly in arrival order", async () => {
    const limiter = createLimiter({ rpm: 10 });
    for (let i = 0; i < 5; i++) void limiter.acquire();

    const order: number[] = [];
    // Queue three; record the order in which they resolve.
    void limiter.acquire().then(() => order.push(1));
    void limiter.acquire().then(() => order.push(2));
    void limiter.acquire().then(() => order.push(3));

    await vi.advanceTimersByTimeAsync(18_000);
    expect(order).toEqual([1, 2, 3]);
  });
});

describe("createLimiter — on429", () => {
  it("stalls ALL queued acquires for >= retryAfter + 1s", async () => {
    const limiter = createLimiter({ rpm: 600 }); // fast refill so only 429 stalls
    // Drain burst so the next acquires queue.
    for (let i = 0; i < 5; i++) void limiter.acquire();
    const a = track(limiter.acquire());
    const b = track(limiter.acquire());

    limiter.on429(7000); // resume at now + 8000

    // At 7999ms: still stalled despite fast refill.
    await vi.advanceTimersByTimeAsync(7999);
    expect(a.done).toBe(false);
    expect(b.done).toBe(false);

    // At 8000ms: released (in FIFO order).
    await vi.advanceTimersByTimeAsync(1);
    expect(a.done).toBe(true);
  });

  it("halves rpm on each 429, flooring at 5", () => {
    const limiter = createLimiter({ rpm: 10 });
    expect(limiter.rpm).toBe(10);
    limiter.on429(0);
    expect(limiter.rpm).toBe(5); // 10 -> 5
    limiter.on429(0);
    expect(limiter.rpm).toBe(5); // floor(5/2)=2 -> floored to 5
    limiter.on429(0);
    expect(limiter.rpm).toBe(5); // still 5
  });

  it("floors at 5 from a higher starting rpm", () => {
    const limiter = createLimiter({ rpm: 100 });
    limiter.on429(0); // 50
    expect(limiter.rpm).toBe(50);
    limiter.on429(0); // 25
    expect(limiter.rpm).toBe(25);
    limiter.on429(0); // 12
    expect(limiter.rpm).toBe(12);
    limiter.on429(0); // 6
    expect(limiter.rpm).toBe(6);
    limiter.on429(0); // 3 -> floored to 5
    expect(limiter.rpm).toBe(5);
  });
});

describe("createLimiter — clock backwards", () => {
  it("tokens accrue normally after a clock jump backwards then forwards", async () => {
    // Test the clock-backwards guard: a backwards NTP step must not stall token
    // accrual until the clock "catches up" to the old lastRefill position.
    //
    // Strategy: use rpm=600 (1 token/100ms) so we only need a short advance.
    // 1. Drain the burst (5 tokens).
    // 2. Queue a waiter — pump arms a timer.
    // 3. Jump the system clock BACK 5 s — without the guard, lastRefill would
    //    still be at T=0 and the elapsed from T=-5000 would be -5000 (skipped),
    //    then the timer fires at its original delay so no new refill time elapses.
    //    With the guard, lastRefill snaps to T=-5000, so the next refill sees
    //    real forward progress from that new base.
    // 4. Advance fake timers by 2000 ms: the pump timer re-fires, computes
    //    elapsed = 2000ms from lastRefill=-5000 → 2000 * (600/60000) = 20 tokens.
    //    The queued waiter should resolve immediately.
    const base = 1_000_000; // arbitrary fixed point
    vi.setSystemTime(base);
    const limiter = createLimiter({ rpm: 600 }); // 10 tokens/s
    // Drain burst.
    for (let i = 0; i < 5; i++) void limiter.acquire();

    // Queue one waiter — needs 1 new token.
    const probe = track(limiter.acquire());

    await vi.advanceTimersByTimeAsync(0);
    expect(probe.done).toBe(false);

    // Jump the system clock BACK by 5 s.
    vi.setSystemTime(base - 5000);
    await vi.advanceTimersByTimeAsync(0);
    expect(probe.done).toBe(false);

    // Advance forward 2 s from the new base. Without the guard, lastRefill is
    // still at `base`, so elapsed = (base-5000+2000) - base = -3000 → skipped,
    // and no tokens accrue for the full 5 s until time catches up.
    // With the guard, lastRefill snaps to base-5000 and elapsed = 2000 ms →
    // 20 tokens → the waiter resolves well within this window.
    await vi.advanceTimersByTimeAsync(2000);
    expect(probe.done).toBe(true);
  });
});

describe("createLimiter — abort", () => {
  it("rejects promptly when the signal aborts while queued", async () => {
    const limiter = createLimiter({ rpm: 10 });
    for (let i = 0; i < 5; i++) void limiter.acquire();

    const ac = new AbortController();
    const probe = track(limiter.acquire(ac.signal));

    await vi.advanceTimersByTimeAsync(0);
    expect(probe.done).toBe(false);

    ac.abort(new Error("user cancelled"));
    await vi.advanceTimersByTimeAsync(0);

    expect(probe.done).toBe(false);
    expect(probe.error).toBeInstanceOf(Error);
    expect((probe.error as Error).message).toBe("user cancelled");
  });

  it("rejects immediately if the signal is already aborted", async () => {
    const limiter = createLimiter({ rpm: 10 });
    const ac = new AbortController();
    ac.abort(new Error("already gone"));
    await expect(limiter.acquire(ac.signal)).rejects.toThrow("already gone");
  });

  it("an aborted queued waiter does not steal the next accruing token", async () => {
    const limiter = createLimiter({ rpm: 10 });
    // Drain the full burst so any further acquire must QUEUE (bucket empty).
    for (let i = 0; i < 5; i++) void limiter.acquire();

    const ac = new AbortController();
    const aborted = track(limiter.acquire(ac.signal)); // queued (head)
    const next = track(limiter.acquire()); // queued behind it

    await vi.advanceTimersByTimeAsync(0);
    expect(aborted.done).toBe(false);
    expect(next.done).toBe(false);

    // Abort the head while still queued, then let one token (6s) accrue.
    ac.abort(new Error("x"));
    await vi.advanceTimersByTimeAsync(6000);

    // The freed token must go to `next`, not be wasted on the aborted waiter.
    expect((aborted.error as Error).message).toBe("x");
    expect(next.done).toBe(true);
  });
});
