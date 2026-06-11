/**
 * Tests for downloadToFile (src/util/download.ts).
 *
 * Uses the mock server's CDN (real sockets) for the happy path, the inactivity
 * watchdog (cdnStallAfter), and a mid-body cut. Content-Length mismatch and
 * empty-body paths use synthetic Response objects for determinism.
 */

import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { downloadToFile } from "../src/util/download.js";
import { ApiError } from "../src/util/errors.js";
import { PART_SUFFIX_PATTERN } from "../src/util/fs.js";
import { PNG_1X1_BYTES } from "./mock-figma/fixtures.js";
import { type MockFigma, startMockFigma } from "./mock-figma/server.js";

let mock: MockFigma;
let dir: string;

beforeAll(async () => {
  mock = await startMockFigma();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(async () => {
  mock.faults.reset();
  for (const k of Object.keys(mock.hits)) delete mock.hits[k];
  for (const k of Object.keys(mock.records)) delete mock.records[k];
  dir = await mkdtemp(path.join(tmpdir(), "fe-dl-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** No leftover .part-* in `dir`. */
async function noPartFiles(): Promise<void> {
  const entries = await readdir(dir);
  expect(entries.filter((e) => PART_SUFFIX_PATTERN.test(e))).toHaveLength(0);
}

describe("downloadToFile — happy path (URL)", () => {
  it("streams CDN bytes to disk and returns the byte count", async () => {
    const dest = path.join(dir, "thumbnail.png");
    const { bytes } = await downloadToFile(mock.cdnThumbUrl("happy"), dest);
    expect(bytes).toBe(PNG_1X1_BYTES.byteLength);
    const buf = await readFile(dest);
    expect(buf.equals(PNG_1X1_BYTES)).toBe(true);
    await noPartFiles();
  });

  it("gzip-encoded response: no truncation error, file equals decompressed payload", async () => {
    // The /cdn/gzip/ route sends Content-Encoding: gzip + Content-Length equal
    // to the COMPRESSED size. undici transparently decompresses, so the bytes
    // written to disk are the decompressed PNG bytes — not the wire bytes. The
    // download must NOT throw a Content-Length mismatch in this case.
    const dest = path.join(dir, "gzip.png");
    const url = `${mock.cdnBaseUrl}/cdn/gzip/test.png`;
    const { bytes } = await downloadToFile(url, dest);
    expect(bytes).toBe(PNG_1X1_BYTES.byteLength);
    const buf = await readFile(dest);
    expect(buf.equals(PNG_1X1_BYTES)).toBe(true);
    await noPartFiles();
  });

  it("non-2xx URL → retryable ApiError(status), tmp gone", async () => {
    const dest = path.join(dir, "x.png");
    mock.faults.cdnFailOnce("boom", 404);
    const err = await downloadToFile(mock.cdnThumbUrl("boom"), dest).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(404);
    await noPartFiles();
  });
});

describe("downloadToFile — happy path (Response)", () => {
  it("streams a provided Response body byte-for-byte", async () => {
    const dest = path.join(dir, "document.json");
    const payload = Buffer.from(JSON.stringify({ hello: "world" }));
    const res = new Response(payload, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const { bytes } = await downloadToFile(res, dest);
    expect(bytes).toBe(payload.byteLength);
    const buf = await readFile(dest);
    expect(buf.equals(payload)).toBe(true);
    await noPartFiles();
  });
});

describe("downloadToFile — inactivity watchdog", () => {
  it("throws a TimeoutError when the body stalls past inactivityMs; tmp gone", async () => {
    const dest = path.join(dir, "stall.png");
    // Send 10 bytes then go silent. Tiny inactivity window so the test is fast.
    mock.faults.cdnStallAfter("stall", 10);
    const err = await downloadToFile(mock.cdnThumbUrl("stall"), dest, {
      inactivityMs: 80,
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe("TimeoutError");
    await noPartFiles();
  });
});

describe("downloadToFile — truncation", () => {
  it("mid-body socket cut → throws, tmp gone", async () => {
    const dest = path.join(dir, "cut.png");
    mock.faults.cdnCutMidBody("cut");
    const err = await downloadToFile(mock.cdnThumbUrl("cut"), dest).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeDefined();
    await noPartFiles();
  });

  it("Content-Length mismatch (clean stream, short body) → retryable ApiError; tmp gone", async () => {
    const dest = path.join(dir, "mismatch.json");
    const body = Buffer.from("12345"); // 5 bytes
    // Declare more than we deliver; the stream still ends cleanly.
    const res = new Response(body, {
      status: 200,
      headers: { "content-length": "999", "content-type": "application/json" },
    });
    const err = await downloadToFile(res, dest).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    await noPartFiles();
  });
});

describe("downloadToFile — cancellation", () => {
  it("rejects with the abort reason when the signal is already aborted", async () => {
    const dest = path.join(dir, "never.png");
    const ac = new AbortController();
    const reason = new Error("user abort");
    ac.abort(reason);
    await expect(
      downloadToFile(mock.cdnThumbUrl("x"), dest, { signal: ac.signal }),
    ).rejects.toBe(reason);
    await noPartFiles();
  });

  // Regression (R2): aborting WHILE the body is streaming must not orphan the
  // `reader.cancel(reason)` rejection. Before the fix, that fire-and-forget
  // cancel rejected with the abort reason and surfaced as an unhandled
  // rejection (a flaky DOMException/AbortError) that could crash the suite.
  it("aborts mid-stream without emitting an unhandled rejection; tmp gone", async () => {
    const dest = path.join(dir, "midabort.png");
    // Serve a prefix then stall, so the download is genuinely in-flight when we
    // abort (rather than already complete).
    mock.faults.cdnStallAfter("midabort", 4);

    const seen: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      seen.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const ac = new AbortController();
      const reason = new Error("mid-stream abort");
      const p = downloadToFile(mock.cdnThumbUrl("midabort"), dest, {
        signal: ac.signal,
        inactivityMs: 10_000,
      });
      // Let the request reach the server and start streaming, then abort.
      await new Promise((r) => setTimeout(r, 50));
      ac.abort(reason);

      await expect(p).rejects.toBe(reason);
      // Drain a few macrotasks so any orphaned cancel rejection would surface.
      await new Promise((r) => setTimeout(r, 50));
      await Promise.resolve();
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }

    expect(seen).toEqual([]);
    await noPartFiles();
  });
});
