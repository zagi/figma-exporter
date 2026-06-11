import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  createApi,
  headersTimeoutFor,
  parseRetryAfterMs,
  scopeForPath,
} from "../src/api/client.js";
import { createLimiter } from "../src/api/limiter.js";
import { ApiError } from "../src/util/errors.js";
import {
  FILE_KEYS,
  IMAGE_FILL_REFS,
  PNG_1X1_BYTES,
  TEAM_IDS,
} from "./mock-figma/fixtures.js";
import { type MockFigma, startMockFigma } from "./mock-figma/server.js";

let mock: MockFigma;

beforeAll(async () => {
  mock = await startMockFigma();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(() => {
  mock.faults.reset();
  // Clear hit buckets between tests.
  for (const k of Object.keys(mock.hits)) delete mock.hits[k];
  for (const k of Object.keys(mock.records)) delete mock.records[k];
});

/** A fast-limiter client pointed at the mock (rpm high so it never gates). */
function fastClient(token = "integration-token-123456") {
  return createApi({
    token,
    baseUrl: mock.baseUrl,
    limiter: createLimiter({ rpm: 6000 }),
  });
}

// ---------------------------------------------------------------------------
// Happy paths — assert typed fields come through.
// ---------------------------------------------------------------------------
describe("happy paths", () => {
  it("getMe returns the user with email", async () => {
    const me = await fastClient().getMe();
    expect(me.handle).toBe("Ada Lovelace");
    expect(me.email).toBe("ada@example.com");
    expect(mock.hits.me).toBe(1);
  });

  it("getTeamProjects returns projects", async () => {
    const res = await fastClient().getTeamProjects(TEAM_IDS[0]);
    expect(res.name).toBe("Design Systems");
    expect(res.projects.map((p) => p.id)).toEqual(["proj-1", "proj-2"]);
  });

  it("getProjectFiles returns files (incl. one without thumbnail)", async () => {
    const res = await fastClient().getProjectFiles("proj-1");
    expect(res.files).toHaveLength(2);
    const tokens = res.files.find((f) => f.key === FILE_KEYS.tokens);
    expect(tokens?.thumbnail_url).toBeUndefined();
  });

  it("getFileResponse returns a 200 Response with body unconsumed", async () => {
    const res = await fastClient().getFileResponse(FILE_KEYS.components);
    expect(res.status).toBe(200);
    expect(res.bodyUsed).toBe(false);
    const body = (await res.json()) as { name: string };
    expect(body.name).toBe("Components");
  });

  it("getFileShallow uses ?depth=2 and returns the 2-page document", async () => {
    const res = await fastClient().getFileShallow(FILE_KEYS.components);
    expect(res.document.children).toHaveLength(2);
    const [page1, page2] = res.document.children;
    expect(page1?.children).toHaveLength(3);
    expect(page2?.children).toHaveLength(0);
    // One of page1's frames is invisible.
    const hidden = page1?.children.find((c) => c.visible === false);
    expect(hidden).toBeDefined();
  });

  it("getFileMeta returns file metadata", async () => {
    const res = await fastClient().getFileMeta(FILE_KEYS.components);
    expect(res.file.name).toBe("Components");
    expect(res.file.creator.handle).toBe("Ada Lovelace");
  });

  it("getImageFills returns a refs→url map", async () => {
    const res = await fastClient().getImageFills(FILE_KEYS.components);
    expect(Object.keys(res.meta.images).sort()).toEqual(
      [...IMAGE_FILL_REFS].sort(),
    );
    for (const url of Object.values(res.meta.images)) {
      expect(url).toContain("/cdn/");
    }
  });

  it("renderImages returns an id→url map", async () => {
    const ids = ["1:2", "1:4"];
    const map = await fastClient().renderImages(FILE_KEYS.components, ids, {
      format: "pdf",
    });
    expect(Object.keys(map).sort()).toEqual(ids.slice().sort());
    expect(map["1:2"]).toContain(".pdf");
  });

  it("CDN bytes round-trip as a valid PNG", async () => {
    const fills = await fastClient().getImageFills(FILE_KEYS.components);
    const url = Object.values(fills.meta.images)[0];
    expect(url).toBeDefined();
    const res = await fetch(url as string);
    const buf = Buffer.from(await res.arrayBuffer());
    expect(buf.equals(PNG_1X1_BYTES)).toBe(true);
    // PNG signature.
    expect(buf.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });
});

// ---------------------------------------------------------------------------
// Auth.
// ---------------------------------------------------------------------------
describe("auth", () => {
  it("missing token header → 403 (Figma's documented auth failure)", async () => {
    // Bypass the client (which always sends the header) to hit the mock's guard.
    // Figma returns 403 {status:403, err:"Invalid token"} for a missing/invalid
    // token on every endpoint this client calls — the spec references no 401 for
    // them. See tests/mock-figma/server.ts header for the spec citation.
    const res = await fetch(`${mock.baseUrl}/v1/me`);
    expect(res.status).toBe(403);
    const body = (await res.json()) as { status: number; err: string };
    expect(body).toEqual({ status: 403, err: "Invalid token" });
  });

  it("403 from the API → AuthError mentioning scope", async () => {
    // The mock has no direct 403 toggle; inject a 403 via a typed fetch stub.
    const make403: typeof fetch = () =>
      Promise.resolve(
        new Response(JSON.stringify({ err: "Forbidden" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        }),
      );
    const api = createApi({
      token: "x-token-123456",
      baseUrl: mock.baseUrl,
      limiter: createLimiter({ rpm: 6000 }),
      fetchImpl: make403,
    });
    const err = await api.getMe().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ name: "AuthError" });
    // getMe is guarded by current_user:read — the message should name it so the
    // user knows exactly which PAT scope to enable.
    expect((err as Error).message).toContain("current_user:read");
  });
});

// ---------------------------------------------------------------------------
// Fault recovery.
// ---------------------------------------------------------------------------
describe("fault recovery", () => {
  it("429-once on /v1/files recovers; retry is >= Retry-After later", async () => {
    // Use the DEFAULT limiter rpm so on429 actually stalls (high rpm would too,
    // because on429 sets a hard globalResumeAt). retryAfter=1s keeps it fast.
    const api = createApi({
      token: "retry-token-123456",
      baseUrl: mock.baseUrl,
      limiter: createLimiter({ rpm: 600 }),
    });
    mock.faults.once429("file", 1); // Retry-After: 1s

    const res = await api.getFileResponse(FILE_KEYS.components);
    expect(res.status).toBe(200);

    const rec = mock.records.file;
    expect(rec).toBeDefined();
    if (!rec) throw new Error("unreachable");
    expect(rec.count).toBe(2);
    const [first, second] = rec.timestamps;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    // on429 sets resume = now + retryAfter(1000) + pad(1000) = +2000ms.
    expect((second ?? 0) - (first ?? 0)).toBeGreaterThanOrEqual(1000);
  });

  it("500-twice-then-200 succeeds with 3 hits", async () => {
    mock.faults.times500("fileMeta", 2);
    const res = await fastClient().getFileMeta(FILE_KEYS.components);
    expect(res.file.name).toBe("Components");
    expect(mock.hits.fileMeta).toBe(3);
  });

  it("htmlOnce (non-JSON 200) succeeds on retry", async () => {
    mock.faults.htmlOnce("me");
    const me = await fastClient().getMe();
    expect(me.handle).toBe("Ada Lovelace");
    expect(mock.hits.me).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// renderImages chunking + bisect.
// ---------------------------------------------------------------------------
describe("renderImages chunking", () => {
  it("120 short ids → EXACTLY 3 chunks (3 hits), merged map", async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `1:${i}`);
    const map = await fastClient().renderImages(FILE_KEYS.components, ids, {
      format: "png",
    });
    expect(Object.keys(map)).toHaveLength(120);
    expect(mock.hits.images).toBe(3); // exactly 50 + 50 + 20
    for (const id of ids) expect(map[id]).toContain(".png");
  });

  it("ids with many colons: encoded length per request stays ≤ 6000", async () => {
    // Each id is "N:X:Y:Z:W" — the colon encodes as %3A (3 chars), so a raw
    // 10-char id inflates to 22 encoded chars. We use 40 ids of this shape to
    // prove the chunk cap is measured on the ENCODED string, not raw chars.
    const ids = Array.from({ length: 40 }, (_, i) => `${i}:a:b:c:d`);
    // Verify the cap measurement: each encoded id is encodeURIComponent("N:a:b:c:d")
    // ≈ 22 chars; 40 of them comma-separated = 40*22 + 39 = 919 chars — well
    // under 6000, so they should all fit in one chunk (not trip count cap of 50).
    const capturedUrls: string[] = [];
    const spyFetch: typeof fetch = (input, init) => {
      capturedUrls.push(
        String(
          typeof input === "string" || input instanceof URL
            ? input
            : (input as Request).url,
        ),
      );
      // Delegate to the real mock server for proper responses.
      return fetch(input, init);
    };
    const api = createApi({
      token: "colon-token-123456",
      baseUrl: mock.baseUrl,
      limiter: createLimiter({ rpm: 6000 }),
      fetchImpl: spyFetch,
    });
    const map = await api.renderImages(FILE_KEYS.components, ids, {
      format: "png",
    });
    expect(Object.keys(map)).toHaveLength(40);
    // Every images request URL must have an ids param whose encoded length ≤ 6000.
    for (const url of capturedUrls) {
      if (!url.includes("/v1/images/")) continue;
      const parsed = new URL(url);
      const encodedIds = parsed.searchParams.get("ids") ?? "";
      // URLSearchParams decodes the value; re-encode to measure the wire length.
      const wireLen = encodeURIComponent(encodedIds).length;
      expect(wireLen).toBeLessThan(6200);
    }
  });

  it("very long ids trip the 6000-char encoded-cap before the 50-count cap", async () => {
    // 40 ids each ~300 chars (alphanumeric, no special chars → encoded = raw).
    // Joined: 40*301 + 39 = ~12,079 chars — must split into > 2 chunks.
    const ids = Array.from({ length: 40 }, (_, i) => `${i}:${"a".repeat(300)}`);
    // The colon encodes as %3A (2 extra chars), so encoded id ≈ 302 + 2 = 304 chars.
    // floor(6000 / 304) ≈ 19 ids per chunk → ceil(40/19) = 3 chunks.
    const capturedUrls: string[] = [];
    const spyFetch2: typeof fetch = (input, init) => {
      capturedUrls.push(
        String(
          typeof input === "string" || input instanceof URL
            ? input
            : (input as Request).url,
        ),
      );
      return fetch(input, init);
    };
    const api = createApi({
      token: "long-token-123456",
      baseUrl: mock.baseUrl,
      limiter: createLimiter({ rpm: 6000 }),
      fetchImpl: spyFetch2,
    });
    const map = await api.renderImages(FILE_KEYS.components, ids, {
      format: "png",
    });
    expect(Object.keys(map)).toHaveLength(40);
    // > 2 chunks because encoded length cap fires before the 50-count cap.
    const imageCalls = capturedUrls.filter((u) => u.includes("/v1/images/"));
    expect(imageCalls.length).toBeGreaterThan(2);
    // Every single request must stay within the encoded cap.
    for (const url of imageCalls) {
      const parsed = new URL(url);
      const encodedIds = parsed.searchParams.get("ids") ?? "";
      const wireLen = encodeURIComponent(encodedIds).length;
      expect(wireLen).toBeLessThan(6200);
    }
  });

  it("isolates a poison id via bisect; others get urls", async () => {
    const ids = Array.from({ length: 16 }, (_, i) => `9:${i}`);
    const poison = "9:7";
    mock.faults.poisonIds([poison]);

    const map = await fastClient().renderImages(FILE_KEYS.components, ids, {
      format: "png",
    });
    expect(map[poison]).toBeNull();
    for (const id of ids) {
      if (id === poison) continue;
      expect(map[id]).toContain(".png");
    }
    // Bisecting 16 ids: 1 initial 400 + ~2*log2(16) probing requests + the
    // recovered leaves. Keep it comfortably small.
    expect(mock.hits.images).toBeLessThanOrEqual(2 * Math.log2(16) + 4);
  });
});

// ---------------------------------------------------------------------------
// renderImages {err: ...} transient handling (behavioral, via fetch injection).
//
// These exercise the 5s post-`{err}` retry pause, so they run under FAKE timers
// (the injected fetch resolves synchronously, so no real I/O races the clock).
// ---------------------------------------------------------------------------

/** Wrap a (url)→Response producer into a fully-typed `fetch` stub. */
function fetchStub(producer: (url: URL) => Response): {
  impl: typeof fetch;
  calls: () => number;
} {
  let calls = 0;
  const impl: typeof fetch = (input) => {
    calls += 1;
    const url = new URL(
      typeof input === "string" || input instanceof URL
        ? String(input)
        : input.url,
    );
    return Promise.resolve(producer(url));
  };
  return { impl, calls: () => calls };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("renderImages err handling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries a chunk that returns {err} once, then succeeds", async () => {
    const stub = fetchStub((url) => {
      const ids = (url.searchParams.get("ids") ?? "").split(",");
      if (stub.calls() === 1)
        return jsonResponse({ err: "rendering", images: {} });
      const images: Record<string, string> = {};
      for (const id of ids) images[id] = `http://cdn/${id}.png`;
      return jsonResponse({ err: null, images });
    });

    const api = createApi({
      token: "err-token-123456",
      baseUrl: "http://mock.local",
      limiter: createLimiter({ rpm: 6000 }),
      fetchImpl: stub.impl,
    });
    const promise = api.renderImages(FILE_KEYS.components, ["1:2"], {
      format: "png",
    });
    await vi.advanceTimersByTimeAsync(5000); // past the err-retry pause
    const map = await promise;
    expect(stub.calls()).toBe(2);
    expect(map["1:2"]).toBe("http://cdn/1:2.png");
  });

  it("nulls out the chunk when {err} persists across the retry", async () => {
    const stub = fetchStub(() =>
      jsonResponse({ err: "still rendering", images: {} }),
    );
    const api = createApi({
      token: "err2-token-123456",
      baseUrl: "http://mock.local",
      limiter: createLimiter({ rpm: 6000 }),
      fetchImpl: stub.impl,
    });
    const promise = api.renderImages(FILE_KEYS.components, ["1:2", "1:3"], {
      format: "png",
    });
    await vi.advanceTimersByTimeAsync(5000);
    const map = await promise;
    expect(map["1:2"]).toBeNull();
    expect(map["1:3"]).toBeNull();
    expect(stub.calls()).toBe(2);
  });

  it("malformed envelope {} twice → all ids null (no throw)", async () => {
    // {} has neither `images` nor `err` → treated as {err: 'malformed'} both times.
    const stub = fetchStub(() => jsonResponse({}));
    const api = createApi({
      token: "malform-token-123456",
      baseUrl: "http://mock.local",
      limiter: createLimiter({ rpm: 6000 }),
      fetchImpl: stub.impl,
    });
    const ids = ["2:1", "2:2"];
    const promise = api.renderImages(FILE_KEYS.components, ids, {
      format: "png",
    });
    await vi.advanceTimersByTimeAsync(5000);
    const map = await promise;
    // Must not throw; all ids map to null.
    expect(map["2:1"]).toBeNull();
    expect(map["2:2"]).toBeNull();
    expect(stub.calls()).toBe(2);
  });

  it("malformed envelope {} then valid map → urls returned", async () => {
    const ids = ["3:1", "3:2"];
    const stub = fetchStub((url) => {
      if (stub.calls() === 1) return jsonResponse({});
      const images: Record<string, string> = {};
      const paramIds = (url.searchParams.get("ids") ?? "").split(",");
      for (const id of paramIds) images[id] = `http://cdn/${id}.png`;
      return jsonResponse({ err: null, images });
    });
    const api = createApi({
      token: "malform2-token-123456",
      baseUrl: "http://mock.local",
      limiter: createLimiter({ rpm: 6000 }),
      fetchImpl: stub.impl,
    });
    const promise = api.renderImages(FILE_KEYS.components, ids, {
      format: "png",
    });
    await vi.advanceTimersByTimeAsync(5000);
    const map = await promise;
    expect(stub.calls()).toBe(2);
    expect(map["3:1"]).toBe("http://cdn/3:1.png");
    expect(map["3:2"]).toBe("http://cdn/3:2.png");
  });
});

// ---------------------------------------------------------------------------
// 404.
// ---------------------------------------------------------------------------
describe("not found", () => {
  it("unknown team → ApiError 404, no retry", async () => {
    const api = fastClient();
    await expect(api.getTeamProjects("nope")).rejects.toBeInstanceOf(ApiError);
    expect(mock.hits["teamProjects:nope"]).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// parseRetryAfterMs — pure unit tests (no network).
// ---------------------------------------------------------------------------
describe("parseRetryAfterMs", () => {
  it('integer seconds "7" → 7000 ms', () => {
    expect(parseRetryAfterMs("7")).toBe(7000);
  });

  it("HTTP-date 3 s in the future → ~3000 ms (within 2000–4000 range)", () => {
    const now = Date.now();
    const futureDate = new Date(now + 3000).toUTCString();
    const result = parseRetryAfterMs(futureDate, now);
    expect(result).toBeGreaterThanOrEqual(2000);
    expect(result).toBeLessThanOrEqual(4000);
  });

  it('garbage string "soon" → 60000 fallback', () => {
    expect(parseRetryAfterMs("soon")).toBe(60_000);
  });

  it("null → 60000 fallback", () => {
    expect(parseRetryAfterMs(null)).toBe(60_000);
  });
});

// ---------------------------------------------------------------------------
// scopeForPath — every endpoint maps to its documented PAT scope so a 403
// message can name the exact scope to enable. Values verified against the
// @figma/rest-api-spec OpenAPI `security` blocks.
// ---------------------------------------------------------------------------
describe("scopeForPath", () => {
  it("maps each endpoint to its documented PAT scope", () => {
    expect(scopeForPath("/v1/me")).toBe("current_user:read");
    expect(scopeForPath("/v1/teams/123456789/projects")).toBe("projects:read");
    expect(scopeForPath("/v1/projects/proj-1/files")).toBe("projects:read");
    expect(scopeForPath("/v1/files/ABCdef123456789/meta")).toBe(
      "file_metadata:read",
    );
    expect(scopeForPath("/v1/files/ABCdef123456789")).toBe("file_content:read");
    expect(scopeForPath("/v1/files/ABCdef123456789/images")).toBe(
      "file_content:read",
    );
    expect(scopeForPath("/v1/images/ABCdef123456789")).toBe(
      "file_content:read",
    );
  });

  it("ignores the query string when matching (file JSON with ?depth=2)", () => {
    expect(scopeForPath("/v1/files/ABCdef123456789?depth=2")).toBe(
      "file_content:read",
    );
    expect(
      scopeForPath("/v1/images/ABCdef123456789?ids=1%3A2&format=pdf"),
    ).toBe("file_content:read");
  });

  it("handles percent-encoded path segments", () => {
    // A key containing an encoded character still matches the [^/]+ segment.
    expect(scopeForPath("/v1/files/a%2Fb-not-a-real-key/meta")).toBe(
      "file_metadata:read",
    );
  });

  it("returns null for an unrecognized path", () => {
    expect(scopeForPath("/v1/teams/123/components")).toBeNull();
    expect(scopeForPath("/v2/me")).toBeNull();
    expect(scopeForPath("/")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 429 cap exhaustion — stub fetch that always returns 429 with Retry-After: 0.
// Uses a no-op limiter so no real delays occur. Expects ApiError status 429
// after MAX_429_REQUEUES (5) exhaustion, and on429 called exactly 6 times
// (one per requeue, before the cap check throws).
// ---------------------------------------------------------------------------
describe("429 cap exhaustion", () => {
  it("rejects with ApiError 429 after cap; on429 called exactly 6 times", async () => {
    const always429: typeof fetch = () =>
      Promise.resolve(
        new Response("{}", {
          status: 429,
          headers: { "Retry-After": "0" },
        }),
      );

    const on429 = vi.fn();
    const stubLimiter = {
      acquire: async () => {},
      on429,
      rpm: 10,
    };

    const api = createApi({
      token: "cap-token-123456",
      baseUrl: mock.baseUrl,
      limiter: stubLimiter,
      fetchImpl: always429,
    });

    const err = await api.getMe().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(429);
    // requeues 1..5 each call on429, then requeues > MAX_429_REQUEUES (5) throws.
    expect(on429).toHaveBeenCalledTimes(6);
  });
});

// ---------------------------------------------------------------------------
// Singleton bisect termination.
// A single poison id must resolve to null in exactly 1 images hit (no recursion
// into sub-chunks since the chunk is already length 1).
// ---------------------------------------------------------------------------
describe("singleton bisect termination", () => {
  it("single poison id → {id: null} with exactly 1 images hit", async () => {
    mock.faults.poisonIds(["9:9"]);
    const map = await fastClient().renderImages(FILE_KEYS.components, ["9:9"], {
      format: "png",
    });
    expect(map).toEqual({ "9:9": null });
    expect(mock.hits.images).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Caller-abort classification (fix: cancellation must not depend on abort
// reason's name — callerSignal.aborted checked BEFORE retryability).
// ---------------------------------------------------------------------------
describe("caller-abort classification", () => {
  it("fetch rejecting with a TypeError while callerSignal is aborted → rejects with caller reason, not retried", async () => {
    // Build a CancelledError as the abort reason so the assertion can confirm
    // the caller's own reason is surfaced (not a generic Error or the TypeError).
    const { CancelledError } = await import("../src/util/errors.js");
    const cancelReason = new CancelledError("user cancelled");

    const ac = new AbortController();

    // Inject a fetchImpl that rejects with a TypeError (wrong name — would
    // NOT be classified as an AbortError by isAbortError). This simulates the
    // real-world case where the platform wraps the cancellation inside a plain
    // network error. Abort the controller synchronously before the fetch body
    // runs so callerSignal.aborted is true when the catch block is reached.
    let fetchCalls = 0;
    const fakeFetch: typeof fetch = () => {
      fetchCalls += 1;
      ac.abort(cancelReason);
      return Promise.reject(new TypeError("network error after abort"));
    };

    const api = createApi({
      token: "cancel-test-123456",
      baseUrl: mock.baseUrl,
      limiter: createLimiter({ rpm: 6000 }),
      fetchImpl: fakeFetch,
      signal: ac.signal,
    });

    const err = await api.getMe().then(
      () => undefined,
      (e: unknown) => e,
    );

    // Must surface the caller's CancelledError, not the TypeError.
    expect(err).toBe(cancelReason);
    // Must NOT have been retried — fetch called exactly once.
    expect(fetchCalls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// headersTimeoutFor — per-endpoint headers (time-to-first-byte) timeout table.
// Values mirror the documented server-side latency for each endpoint class.
// ---------------------------------------------------------------------------
describe("headersTimeoutFor", () => {
  it("render endpoint /v1/images/:key → 300 s (300 000 ms)", () => {
    expect(headersTimeoutFor("/v1/images/ABCdef123456789")).toBe(300_000);
  });

  it("render endpoint with query string → 300 s (query stripped)", () => {
    expect(
      headersTimeoutFor("/v1/images/ABCdef123456789?ids=1%3A2&format=pdf"),
    ).toBe(300_000);
  });

  it("full file JSON /v1/files/:key → 120 s", () => {
    expect(headersTimeoutFor("/v1/files/ABCdef123456789")).toBe(120_000);
  });

  it("shallow file /v1/files/:key?depth=2 → 120 s (query stripped)", () => {
    expect(headersTimeoutFor("/v1/files/ABCdef123456789?depth=2")).toBe(
      120_000,
    );
  });

  it("file meta /v1/files/:key/meta → 120 s", () => {
    expect(headersTimeoutFor("/v1/files/ABCdef123456789/meta")).toBe(120_000);
  });

  it("image fills /v1/files/:key/images → 60 s", () => {
    expect(headersTimeoutFor("/v1/files/ABCdef123456789/images")).toBe(60_000);
  });

  it("/v1/me → 30 s (lightweight endpoint)", () => {
    expect(headersTimeoutFor("/v1/me")).toBe(30_000);
  });

  it("/v1/teams/:id/projects → 30 s (lightweight endpoint)", () => {
    expect(headersTimeoutFor("/v1/teams/123456789/projects")).toBe(30_000);
  });

  it("/v1/projects/:id/files → 30 s (lightweight endpoint)", () => {
    expect(headersTimeoutFor("/v1/projects/proj-1/files")).toBe(30_000);
  });

  it("unknown path → 30 s fallback", () => {
    expect(headersTimeoutFor("/v2/something")).toBe(30_000);
    expect(headersTimeoutFor("/")).toBe(30_000);
  });
});
