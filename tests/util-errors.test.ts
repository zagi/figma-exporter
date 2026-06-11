import { describe, expect, it } from "vitest";
import {
  ApiError,
  AuthError,
  CliError,
  isAbortError,
  isDiskFullError,
  isTimeoutError,
} from "../src/util/errors.js";

// ---------------------------------------------------------------------------
// CliError
// ---------------------------------------------------------------------------
describe("CliError", () => {
  it("has default exitCode 2", () => {
    const err = new CliError("something went wrong");
    expect(err.exitCode).toBe(2);
    expect(err).toBeInstanceOf(Error);
  });

  it("accepts a custom exitCode", () => {
    const err = new CliError("custom", 5);
    expect(err.exitCode).toBe(5);
  });

  it("has name CliError", () => {
    const err = new CliError("x");
    expect(err.name).toBe("CliError");
  });
});

// ---------------------------------------------------------------------------
// ApiError
// ---------------------------------------------------------------------------
describe("ApiError", () => {
  it("has exitCode 1", () => {
    const err = new ApiError("bad gateway", 502);
    expect(err.exitCode).toBe(1);
  });

  it("carries status", () => {
    const err = new ApiError("rate limited", 429);
    expect(err.status).toBe(429);
  });

  it("carries retryAfterMs when provided", () => {
    const err = new ApiError("rate limited", 429, 5000);
    expect(err.retryAfterMs).toBe(5000);
  });

  it("retryAfterMs is undefined when omitted", () => {
    const err = new ApiError("server error", 500);
    expect(err.retryAfterMs).toBeUndefined();
  });

  it("is instanceof CliError", () => {
    const err = new ApiError("bad", 400);
    expect(err).toBeInstanceOf(CliError);
  });

  it("is instanceof Error", () => {
    const err = new ApiError("bad", 400);
    expect(err).toBeInstanceOf(Error);
  });
});

// ---------------------------------------------------------------------------
// AuthError
// ---------------------------------------------------------------------------
describe("AuthError", () => {
  it("has exitCode 3", () => {
    const err = new AuthError("not authenticated");
    expect(err.exitCode).toBe(3);
  });

  it("is instanceof CliError", () => {
    const err = new AuthError("x");
    expect(err).toBeInstanceOf(CliError);
  });
});

// ---------------------------------------------------------------------------
// isAbortError
// ---------------------------------------------------------------------------
describe("isAbortError", () => {
  it("returns true for a DOMException with name AbortError", () => {
    const err = new DOMException("aborted", "AbortError");
    expect(isAbortError(err)).toBe(true);
  });

  it("returns true when cause is an AbortError", () => {
    const cause = new DOMException("aborted", "AbortError");
    const wrapper = new Error("fetch failed", { cause });
    expect(isAbortError(wrapper)).toBe(true);
  });

  it("returns false for a TimeoutError", () => {
    const err = new DOMException("timed out", "TimeoutError");
    expect(isAbortError(err)).toBe(false);
  });

  it("returns false for a generic Error", () => {
    expect(isAbortError(new Error("nope"))).toBe(false);
  });

  it("returns false for non-Error values", () => {
    expect(isAbortError(null)).toBe(false);
    expect(isAbortError("abort")).toBe(false);
    expect(isAbortError(42)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isTimeoutError
// ---------------------------------------------------------------------------
describe("isTimeoutError", () => {
  it("returns true for a DOMException with name TimeoutError", () => {
    // AbortSignal.timeout() throws a DOMException named "TimeoutError"
    const err = new DOMException("timed out", "TimeoutError");
    expect(isTimeoutError(err)).toBe(true);
  });

  it("returns true when cause is a TimeoutError", () => {
    const cause = new DOMException("timed out", "TimeoutError");
    const wrapper = new Error("fetch failed", { cause });
    expect(isTimeoutError(wrapper)).toBe(true);
  });

  it("returns false for an AbortError", () => {
    const err = new DOMException("aborted", "AbortError");
    expect(isTimeoutError(err)).toBe(false);
  });

  it("returns false for a generic Error", () => {
    expect(isTimeoutError(new Error("nope"))).toBe(false);
  });

  it("returns false for non-Error values", () => {
    expect(isTimeoutError(null)).toBe(false);
    expect(isTimeoutError("timeout")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isDiskFullError
// ---------------------------------------------------------------------------
describe("isDiskFullError", () => {
  it("returns true for an ENOSPC error", () => {
    const err = Object.assign(new Error("write failed"), { code: "ENOSPC" });
    expect(isDiskFullError(err)).toBe(true);
  });

  it("returns true for an EDQUOT error", () => {
    const err = Object.assign(new Error("quota"), { code: "EDQUOT" });
    expect(isDiskFullError(err)).toBe(true);
  });

  it("returns true when ENOSPC is nested in .cause", () => {
    const inner = Object.assign(new Error("no space"), { code: "ENOSPC" });
    const wrapper = new Error("pipeline failed", { cause: inner });
    expect(isDiskFullError(wrapper)).toBe(true);
  });

  it("returns true for a plain object carrying the code (not an Error)", () => {
    expect(isDiskFullError({ code: "ENOSPC" })).toBe(true);
  });

  it("returns false for an unrelated errno (EACCES)", () => {
    const err = Object.assign(new Error("perm"), { code: "EACCES" });
    expect(isDiskFullError(err)).toBe(false);
  });

  it("returns false for a generic Error and non-Error values", () => {
    expect(isDiskFullError(new Error("nope"))).toBe(false);
    expect(isDiskFullError(null)).toBe(false);
    expect(isDiskFullError(undefined)).toBe(false);
    expect(isDiskFullError("ENOSPC")).toBe(false);
  });

  it("does not loop forever on a self-referential cause chain", () => {
    const err = new Error("x") as Error & { cause?: unknown };
    err.cause = err;
    expect(isDiskFullError(err)).toBe(false);
  });
});
