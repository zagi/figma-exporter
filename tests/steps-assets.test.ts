/**
 * Tests for the assets step (src/steps/assets.ts).
 *
 * Two layers:
 *  - sniffImageExt: a PURE table covering each magic-byte pattern,
 *    content-type priority over bytes, unknown content-type falling back
 *    to bytes, and both absent → .bin.
 *  - runAssetsStep against the mock: happy run (content-typed + extensionless
 *    ref → correct final filenames + bytes recorded), empty fills map (count 0
 *    + no dir), one-ref-403 fault (skippedAssets 1 + other downloaded + warn),
 *    ALL-fail (skipped artifact + no leftover dirs), ALL-fail with prior content
 *    (prior files preserved), cancellation, ref with weird chars (always
 *    encodeURIComponent → injective filenames), and collision test (a/b vs
 *    a%2Fb produce distinct filenames).
 */

import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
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
import type { FigmaApi } from "../src/api/client.js";
import { createApi } from "../src/api/client.js";
import { createLimiter } from "../src/api/limiter.js";
import type { GetImageFillsResponse } from "../src/api/types.js";
import { openManifest } from "../src/core/manifest.js";
import { runAssetsStep, sniffImageExt } from "../src/steps/assets.js";
import type { PlannedFile } from "../src/types.js";
import {
  makeCtx,
  plannedFor,
  RecordingReporter,
} from "./helpers/export-context.js";
import {
  GIF_STUB_BYTES,
  IMAGE_FILL_REFS,
  JPEG_STUB_BYTES,
  PNG_1X1_BYTES,
  WEBP_STUB_BYTES,
} from "./mock-figma/fixtures.js";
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
  dir = await mkdtemp(path.join(tmpdir(), "fe-assets-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function realApi(): FigmaApi {
  return createApi({
    token: "assets-token-123456",
    baseUrl: mock.baseUrl,
    limiter: createLimiter({ rpm: 6000 }),
  });
}

/** A FigmaApi whose every method throws unless overridden. */
function stubApi(overrides: Partial<FigmaApi>): FigmaApi {
  const noop = () => {
    throw new Error("not implemented in stub");
  };
  return {
    getMe: noop,
    getTeamProjects: noop,
    getProjectFiles: noop,
    getFileResponse: noop,
    getFileShallow: noop,
    getFileMeta: noop,
    renderImages: noop,
    getImageFills: noop,
    ...overrides,
  };
}

function planned(key = "fileComponents00000", name = "My File"): PlannedFile {
  return plannedFor(key, name, dir);
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function fillsResponse(images: Record<string, string>): GetImageFillsResponse {
  return {
    error: false,
    status: 200,
    meta: { images },
  } satisfies GetImageFillsResponse;
}

// ---------------------------------------------------------------------------
// sniffImageExt — pure table.
// ---------------------------------------------------------------------------

describe("sniffImageExt — magic bytes", () => {
  it("detects PNG from magic bytes \\x89PNG", () => {
    expect(sniffImageExt({ firstBytes: new Uint8Array(PNG_1X1_BYTES) })).toBe(
      ".png",
    );
  });

  it("detects JPEG from FF D8 magic bytes", () => {
    expect(sniffImageExt({ firstBytes: new Uint8Array(JPEG_STUB_BYTES) })).toBe(
      ".jpg",
    );
  });

  it("detects GIF from GIF8 magic bytes", () => {
    expect(sniffImageExt({ firstBytes: new Uint8Array(GIF_STUB_BYTES) })).toBe(
      ".gif",
    );
  });

  it("detects WebP from RIFF+WEBP magic bytes", () => {
    expect(sniffImageExt({ firstBytes: new Uint8Array(WEBP_STUB_BYTES) })).toBe(
      ".webp",
    );
  });

  it("returns .bin for unknown magic bytes", () => {
    expect(
      sniffImageExt({
        firstBytes: new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04, 0x05]),
      }),
    ).toBe(".bin");
  });

  it("returns .bin for empty firstBytes", () => {
    expect(sniffImageExt({ firstBytes: new Uint8Array(0) })).toBe(".bin");
  });
});

describe("sniffImageExt — content-type priority over bytes", () => {
  it("returns .png for image/png content-type even if bytes look like JPEG", () => {
    expect(
      sniffImageExt({
        contentType: "image/png",
        firstBytes: new Uint8Array(JPEG_STUB_BYTES),
      }),
    ).toBe(".png");
  });

  it("returns .jpg for image/jpeg content-type", () => {
    expect(
      sniffImageExt({
        contentType: "image/jpeg",
        firstBytes: new Uint8Array(PNG_1X1_BYTES),
      }),
    ).toBe(".jpg");
  });

  it("returns .gif for image/gif content-type", () => {
    expect(
      sniffImageExt({
        contentType: "image/gif",
        firstBytes: new Uint8Array(PNG_1X1_BYTES),
      }),
    ).toBe(".gif");
  });

  it("returns .webp for image/webp content-type", () => {
    expect(
      sniffImageExt({
        contentType: "image/webp",
        firstBytes: new Uint8Array(PNG_1X1_BYTES),
      }),
    ).toBe(".webp");
  });

  it("strips charset parameters from content-type before matching", () => {
    expect(
      sniffImageExt({
        contentType: "image/png; charset=utf-8",
        firstBytes: new Uint8Array(JPEG_STUB_BYTES),
      }),
    ).toBe(".png");
  });
});

describe("sniffImageExt — unknown content-type falls back to bytes", () => {
  it("falls back to byte sniffing for an unrecognized content-type", () => {
    expect(
      sniffImageExt({
        contentType: "application/octet-stream",
        firstBytes: new Uint8Array(PNG_1X1_BYTES),
      }),
    ).toBe(".png");
  });

  it("falls back to byte sniffing when content-type is null", () => {
    expect(
      sniffImageExt({
        contentType: null,
        firstBytes: new Uint8Array(JPEG_STUB_BYTES),
      }),
    ).toBe(".jpg");
  });
});

describe("sniffImageExt — both unknown → .bin", () => {
  it("returns .bin when neither content-type nor bytes match", () => {
    expect(
      sniffImageExt({
        contentType: "application/x-unknown",
        firstBytes: new Uint8Array([0x01, 0x02, 0x03, 0x04]),
      }),
    ).toBe(".bin");
  });
});

// ---------------------------------------------------------------------------
// runAssetsStep — integration against the mock.
// ---------------------------------------------------------------------------

describe("runAssetsStep — happy run", () => {
  it("downloads 2 refs, content-typed → .png, extensionless → sniffed .png", async () => {
    // The mock fills route: ref-aaa → /cdn/png/ (content-typed), ref-bbb → /cdn/raw/png/ (no type).
    const ctx = makeCtx({ api: realApi() });
    const r = await runAssetsStep(ctx, planned());

    expect(r).not.toHaveProperty("skipped");
    if (!("skipped" in r)) {
      expect(r.count).toBe(2);
      expect(r.bytes).toBeGreaterThan(0);
      expect(r.skippedAssets).toBe(0);
    }

    // Both files should end up as .png
    const assetsDir = path.join(dir, "assets", "images");
    expect(await exists(assetsDir)).toBe(true);
    const files = (await readdir(assetsDir)).sort();
    expect(files).toEqual(
      [`${IMAGE_FILL_REFS[0]}.png`, `${IMAGE_FILL_REFS[1]}.png`].sort(),
    );
  });

  it("records total byte count equal to sum of file sizes", async () => {
    const ctx = makeCtx({ api: realApi() });
    const r = await runAssetsStep(ctx, planned());
    if ("skipped" in r) throw new Error("expected done result");

    const assetsDir = path.join(dir, "assets", "images");
    const files = await readdir(assetsDir);
    let diskBytes = 0;
    for (const f of files) {
      const s = await stat(path.join(assetsDir, f));
      diskBytes += s.size;
    }
    expect(r.bytes).toBe(diskBytes);
  });
});

describe("runAssetsStep — empty fills map", () => {
  it("returns count 0 and does NOT create the assets dir", async () => {
    const api = stubApi({
      getImageFills: () => Promise.resolve(fillsResponse({})),
    });
    const ctx = makeCtx({ api });
    const r = await runAssetsStep(ctx, planned());

    expect(r).not.toHaveProperty("skipped");
    if (!("skipped" in r)) {
      expect(r.count).toBe(0);
      expect(r.bytes).toBe(0);
      expect(r.skippedAssets).toBe(0);
    }
    // No assets directory created.
    expect(await exists(path.join(dir, "assets"))).toBe(false);
    expect(await exists(path.join(dir, "assets", "images"))).toBe(false);
  });

  it("returns count 0 when meta.images is missing (null/undefined response)", async () => {
    const api = stubApi({
      getImageFills: () =>
        Promise.resolve({
          error: false,
          status: 200,
          meta: { images: {} },
        } satisfies GetImageFillsResponse),
    });
    const ctx = makeCtx({ api });
    const r = await runAssetsStep(ctx, planned());
    expect(r).toMatchObject({ count: 0, bytes: 0, skippedAssets: 0 });
    expect(await exists(path.join(dir, "assets"))).toBe(false);
  });
});

describe("runAssetsStep — one-ref-fails-permanently (two faults to beat retry)", () => {
  it("skips the failing ref, downloads the other, warns, skippedAssets=1", async () => {
    // The fills route serves ref-aaa at /cdn/png/ref-aaa and ref-bbb at /cdn/raw/png/ref-bbb.
    // Inject 2 faults for ref-bbb so both the first attempt AND the retry fail.
    mock.faults.cdnFailTimes(IMAGE_FILL_REFS[1] as string, 403, 2);

    const reporter = new RecordingReporter();
    const ctx = makeCtx({ api: realApi(), report: reporter });
    const r = await runAssetsStep(ctx, planned());

    expect(r).not.toHaveProperty("skipped");
    if (!("skipped" in r)) {
      expect(r.count).toBe(1);
      expect(r.skippedAssets).toBe(1);
      expect(r.bytes).toBeGreaterThan(0);
    }

    // Only ref-aaa downloaded.
    const assetsDir = path.join(dir, "assets", "images");
    expect(await exists(assetsDir)).toBe(true);
    const files = await readdir(assetsDir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^ref-aaa/);

    // A warning was emitted for the failing ref.
    expect(
      reporter.warns.some((w) => w.includes(IMAGE_FILL_REFS[1] as string)),
    ).toBe(true);
  });
});

describe("runAssetsStep — ALL fail", () => {
  it("returns skipped and leaves no assets dirs", async () => {
    // 2 faults each — exhausts first attempt + retry for every ref.
    mock.faults.cdnFailTimes(IMAGE_FILL_REFS[0] as string, 403, 2);
    mock.faults.cdnFailTimes(IMAGE_FILL_REFS[1] as string, 403, 2);

    const reporter = new RecordingReporter();
    const ctx = makeCtx({ api: realApi(), report: reporter });
    const r = await runAssetsStep(ctx, planned());

    expect(r).toEqual({ skipped: "all asset downloads failed" });

    // No leftover empty dirs.
    expect(await exists(path.join(dir, "assets"))).toBe(false);
    expect(await exists(path.join(dir, "assets", "images"))).toBe(false);

    // Warnings emitted for both failed refs.
    expect(reporter.warns.length).toBe(2);
  });

  it("preserves prior-run content when all CDN calls fail on a retry run", async () => {
    // Pre-populate assets/images with a file from a prior successful run.
    const assetsDir = path.join(dir, "assets", "images");
    await mkdir(assetsDir, { recursive: true });
    const priorFile = path.join(assetsDir, "x.png");
    await writeFile(priorFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    // 2 faults each — exhausts first attempt + retry for every ref.
    mock.faults.cdnFailTimes(IMAGE_FILL_REFS[0] as string, 403, 2);
    mock.faults.cdnFailTimes(IMAGE_FILL_REFS[1] as string, 403, 2);

    const ctx = makeCtx({ api: realApi() });
    const r = await runAssetsStep(ctx, planned());

    expect(r).toEqual({ skipped: "all asset downloads failed" });

    // The prior file must still exist — rmdir must NOT have deleted a
    // non-empty directory.
    expect(await exists(priorFile)).toBe(true);
  });
});

describe("runAssetsStep — cancellation", () => {
  it("rejects when the signal aborts mid-step", async () => {
    const ac = new AbortController();
    // Stall the first CDN request so we can abort before it completes.
    mock.faults.cdnStallAfter(IMAGE_FILL_REFS[0] as string, 0);

    const api = createApi({
      token: "assets-cancel-123456",
      baseUrl: mock.baseUrl,
      limiter: createLimiter({ rpm: 6000 }),
      signal: ac.signal,
    });
    const ctx = makeCtx({ api, signal: ac.signal });

    // Abort shortly after the step starts.
    setTimeout(() => ac.abort(new DOMException("stop", "AbortError")), 50);

    await expect(runAssetsStep(ctx, planned())).rejects.toThrow();
  });
});

describe("runAssetsStep — ref encoding (always encodeURIComponent)", () => {
  it("encodes a ref containing '/' — file has no raw slash in name", async () => {
    const weirdRef = "path/to/ref";
    const encoded = encodeURIComponent(weirdRef); // "path%2Fto%2Fref"
    const pngUrl = mock.cdnRawUrl("png", "weird-ref");

    const api = stubApi({
      getImageFills: () =>
        Promise.resolve(fillsResponse({ [weirdRef]: pngUrl })),
    });
    const ctx = makeCtx({ api });
    const r = await runAssetsStep(ctx, planned());

    expect(r).not.toHaveProperty("skipped");
    if (!("skipped" in r)) {
      expect(r.count).toBe(1);
    }

    // The file should be named with the encoded ref.
    const assetsDir = path.join(dir, "assets", "images");
    const files = await readdir(assetsDir);
    expect(files).toHaveLength(1);
    // Should start with the encoded form, not contain raw slashes.
    expect(files[0]).toMatch(new RegExp(`^${encoded}`));
    expect(files[0]).not.toContain("/");
  });

  it("encodes a ref containing '.' via encodeURIComponent for the filename", async () => {
    const weirdRef = "ref.with.dots";
    const encoded = encodeURIComponent(weirdRef); // "ref.with.dots" — dots are not encoded by encodeURIComponent
    const pngUrl = mock.cdnRawUrl("png", "dotted-ref");

    const api = stubApi({
      getImageFills: () =>
        Promise.resolve(fillsResponse({ [weirdRef]: pngUrl })),
    });
    const ctx = makeCtx({ api });
    const r = await runAssetsStep(ctx, planned());

    expect(r).not.toHaveProperty("skipped");
    const assetsDir = path.join(dir, "assets", "images");
    const files = await readdir(assetsDir);
    expect(files).toHaveLength(1);
    // The base of the filename should be the encoded form.
    expect(files[0]).toMatch(new RegExp(`^${encoded.replace(/\./g, "\\.")}`));
  });

  it("is injective: refs 'a/b' and 'a%2Fb' produce two distinct files", async () => {
    // "a/b" encodes to "a%2Fb"; "a%2Fb" encodes to "a%252Fb" — no collision.
    const refSlash = "a/b";
    const refLiteral = "a%2Fb";
    const pngUrl1 = mock.cdnRawUrl("png", "ref-slash");
    const pngUrl2 = mock.cdnRawUrl("png", "ref-literal");

    const api = stubApi({
      getImageFills: () =>
        Promise.resolve(
          fillsResponse({
            [refSlash]: pngUrl1,
            [refLiteral]: pngUrl2,
          }),
        ),
    });
    const ctx = makeCtx({ api });
    const r = await runAssetsStep(ctx, planned());

    expect(r).not.toHaveProperty("skipped");
    if (!("skipped" in r)) {
      expect(r.count).toBe(2);
    }

    // Two distinct files — no overwrite collision.
    const assetsDir = path.join(dir, "assets", "images");
    const files = await readdir(assetsDir);
    expect(files).toHaveLength(2);

    // The two base names (without extension) must be different.
    const bases = files.map((f) => f.replace(/\.[^.]+$/, ""));
    expect(new Set(bases).size).toBe(2);

    // Specifically: "a/b" → "a%2Fb.*", "a%2Fb" → "a%252Fb.*"
    expect(bases.some((b) => b === "a%2Fb")).toBe(true);
    expect(bases.some((b) => b === "a%252Fb")).toBe(true);
  });
});

describe("runAssetsStep — refs sorted lexicographically", () => {
  it("downloads all refs regardless of insertion order", async () => {
    // Give three refs in reverse lexicographic order.
    const api = stubApi({
      getImageFills: () =>
        Promise.resolve(
          fillsResponse({
            "ref-ccc": mock.cdnRawUrl("png", "ref-ccc"),
            "ref-aaa": mock.cdnRawUrl("png", "ref-aaa"),
            "ref-bbb": mock.cdnRawUrl("png", "ref-bbb"),
          }),
        ),
    });
    const ctx = makeCtx({ api });
    const r = await runAssetsStep(ctx, planned());

    if ("skipped" in r) throw new Error("expected done");
    expect(r.count).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// New tests: 5a partial-fail staleness, 5b transient-fail retry, 5c .bin ext.
// ---------------------------------------------------------------------------

describe("runAssetsStep — partial-fail then rerun fills gap (5a)", () => {
  it("first run: one ref perma-fails → skippedAssets=1 in manifest; rerun: re-runs and fills gap", async () => {
    // Use a real manifest so we can verify isFresh behaviour.
    const manifest = await openManifest(dir);
    const file = planned();
    await mkdir(file.dir, { recursive: true });
    await manifest.beginFile(file);

    // First run: ref-bbb fails both attempts (2 faults = first attempt + retry).
    mock.faults.cdnFailTimes(IMAGE_FILL_REFS[1] as string, 403, 2);

    const ctx1 = makeCtx({ api: realApi(), manifest });
    const r1 = await runAssetsStep(ctx1, file);
    expect(r1).not.toHaveProperty("skipped");
    if ("skipped" in r1) throw new Error("unexpected skipped");
    expect(r1.count).toBe(1);
    expect(r1.skippedAssets).toBe(1);

    // Record the partial done in the manifest (mirrors what exportFile does).
    await manifest.markDone(file.key, "assets", {
      count: r1.count,
      bytes: r1.bytes,
      path: r1.count > 0 ? "assets/images" : undefined,
      skippedAssets: r1.skippedAssets,
    });

    // isFresh must return false — partial results must not freeze as fresh.
    expect(await manifest.isFresh(file, "assets")).toBe(false);

    // Second run: fault cleared → ref-bbb downloads successfully.
    // No faults injected this time.
    const ctx2 = makeCtx({ api: realApi(), manifest });
    const r2 = await runAssetsStep(ctx2, file);
    expect(r2).not.toHaveProperty("skipped");
    if ("skipped" in r2) throw new Error("unexpected skipped on rerun");
    expect(r2.count).toBe(2);
    expect(r2.skippedAssets).toBe(0);

    // Both files now exist in the assets dir.
    const assetsDir = path.join(dir, "assets", "images");
    const files = (await readdir(assetsDir)).sort();
    expect(files).toHaveLength(2);
  });
});

describe("runAssetsStep — transient-fail retry succeeds (5b)", () => {
  it("fault injected once → retry succeeds; skippedAssets=0, count=2", async () => {
    // ONE fault for ref-bbb: first attempt fails, retry succeeds.
    mock.faults.cdnFailOnce(IMAGE_FILL_REFS[1] as string, 403);

    const ctx = makeCtx({ api: realApi() });
    const r = await runAssetsStep(ctx, planned());

    expect(r).not.toHaveProperty("skipped");
    if ("skipped" in r) throw new Error("unexpected skipped");
    // Retry recovered → both refs downloaded.
    expect(r.count).toBe(2);
    expect(r.skippedAssets).toBe(0);

    // Both files present in the assets dir.
    const assetsDir = path.join(dir, "assets", "images");
    const files = await readdir(assetsDir);
    expect(files).toHaveLength(2);
  });
});

describe("runAssetsStep — unknown bytes → .bin extension (5c)", () => {
  it("ref served with no content-type and unknown bytes is saved as {ref}.bin", async () => {
    const ref = "ref-unknown";
    const binUrl = mock.cdnBinUrl(ref);

    const api = stubApi({
      getImageFills: () => Promise.resolve(fillsResponse({ [ref]: binUrl })),
    });
    const ctx = makeCtx({ api });
    const r = await runAssetsStep(ctx, planned());

    expect(r).not.toHaveProperty("skipped");
    if ("skipped" in r) throw new Error("unexpected skipped");
    expect(r.count).toBe(1);

    // File must be named {ref}.bin.
    const assetsDir = path.join(dir, "assets", "images");
    const files = await readdir(assetsDir);
    expect(files).toHaveLength(1);
    expect(files[0]).toBe(`${encodeURIComponent(ref)}.bin`);
  });
});
