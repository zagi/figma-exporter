/**
 * Tests for the thumbnail step (src/steps/thumbnail.ts).
 *
 * The step must NEVER throw except for cancellation; failures become
 * { skipped: reason }. Covers: direct listing-URL download, null-URL → render
 * fallback (images route hit), expired-URL (403) → meta-refresh retry, and the
 * no-renderable-content skip.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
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
import { runThumbnailStep } from "../src/steps/thumbnail.js";
import type { PlannedFile } from "../src/types.js";
import { makeCtx, plannedFor } from "./helpers/export-context.js";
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
  dir = await mkdtemp(path.join(tmpdir(), "fe-thumb-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function realApi(): FigmaApi {
  return createApi({
    token: "thumb-token-123456",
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

describe("runThumbnailStep — direct listing URL", () => {
  it("downloads the listing thumbnail to thumbnail.png", async () => {
    const file: PlannedFile = plannedFor("KEY1234567890abcd", "F", dir, {
      thumbnailUrl: mock.cdnThumbUrl("listing"),
    });
    const ctx = makeCtx({ api: realApi() });
    const r = await runThumbnailStep(ctx, file);
    expect(r).toEqual({ bytes: PNG_1X1_BYTES.byteLength });
    const buf = await readFile(path.join(dir, "thumbnail.png"));
    expect(buf.equals(PNG_1X1_BYTES)).toBe(true);
  });
});

describe("runThumbnailStep — null URL → render fallback", () => {
  it("renders the first CANVAS and downloads it (images route hit)", async () => {
    // No listing URL → the step shallow-fetches, renders page 0:1, downloads.
    const file: PlannedFile = plannedFor(
      "fileComponents00000",
      "Components",
      dir,
      { thumbnailUrl: null },
    );
    const ctx = makeCtx({ api: realApi() });
    const r = await runThumbnailStep(ctx, file);
    expect(r).toMatchObject({ bytes: expect.any(Number) });
    // The render endpoint was used.
    expect(mock.hits.images).toBe(1);
    expect(mock.hits.file).toBeGreaterThanOrEqual(1); // getFileShallow
    const buf = await readFile(path.join(dir, "thumbnail.png"));
    expect(buf.equals(PNG_1X1_BYTES)).toBe(true);
  });

  it("skips with 'no renderable content' when the document has no CANVAS", async () => {
    const api = stubApi({
      getFileShallow: () =>
        Promise.resolve({
          name: "Empty",
          role: "owner",
          lastModified: "x",
          editorType: "figma",
          version: "1",
          document: {
            id: "0:0",
            name: "Document",
            type: "DOCUMENT",
            scrollBehavior: "SCROLLS",
            children: [],
          },
          components: {},
          componentSets: {},
          schemaVersion: 0,
          styles: {},
        }),
    });
    const file: PlannedFile = plannedFor("KEY1234567890abcd", "F", dir, {
      thumbnailUrl: null,
    });
    const r = await runThumbnailStep(makeCtx({ api }), file);
    expect(r).toEqual({ skipped: "no renderable content" });
  });
});

describe("runThumbnailStep — expired URL → meta refresh", () => {
  it("refetches a fresh URL via meta after a 403 and retries once", async () => {
    const listing = mock.cdnThumbUrl("expired");
    const fresh = mock.cdnThumbUrl("fresh");
    // First CDN hit to the "expired" token returns 403.
    mock.faults.cdnFailOnce("expired", 403);

    const api = stubApi({
      // The fresh URL is served from the meta refetch.
      getFileMeta: () =>
        Promise.resolve({
          file: {
            name: "F",
            folder_name: "x",
            last_touched_at: "x",
            creator: { id: "u", handle: "h", img_url: "i" },
            last_touched_by: { id: "u", handle: "h", img_url: "i" },
            thumbnail_url: fresh,
            editorType: "figma",
            role: "owner",
            version: "1",
          },
        }),
    });
    const file: PlannedFile = plannedFor("KEY1234567890abcd", "F", dir, {
      thumbnailUrl: listing,
    });

    const r = await runThumbnailStep(makeCtx({ api }), file);
    expect(r).toMatchObject({ bytes: PNG_1X1_BYTES.byteLength });
    const buf = await readFile(path.join(dir, "thumbnail.png"));
    expect(buf.equals(PNG_1X1_BYTES)).toBe(true);
  });

  it("falls through to skip when refresh and render both fail", async () => {
    const listing = mock.cdnThumbUrl("expired2");
    mock.faults.cdnFailOnce("expired2", 403);
    const api = stubApi({
      // Meta refetch yields no usable URL; render finds no CANVAS.
      getFileMeta: () =>
        Promise.resolve({
          file: {
            name: "F",
            folder_name: "x",
            last_touched_at: "x",
            creator: { id: "u", handle: "h", img_url: "i" },
            last_touched_by: { id: "u", handle: "h", img_url: "i" },
            editorType: "figma",
            role: "owner",
            version: "1",
          },
        }),
      getFileShallow: () =>
        Promise.resolve({
          name: "Empty",
          role: "owner",
          lastModified: "x",
          editorType: "figma",
          version: "1",
          document: {
            id: "0:0",
            name: "Document",
            type: "DOCUMENT",
            scrollBehavior: "SCROLLS",
            children: [],
          },
          components: {},
          componentSets: {},
          schemaVersion: 0,
          styles: {},
        }),
    });
    const file: PlannedFile = plannedFor("KEY1234567890abcd", "F", dir, {
      thumbnailUrl: listing,
    });
    const r = await runThumbnailStep(makeCtx({ api }), file);
    expect(r).toEqual({ skipped: "no renderable content" });
  });
});

describe("runThumbnailStep — cancellation", () => {
  it("re-throws an abort instead of returning a skip", async () => {
    const reason = new DOMException("aborted", "AbortError");
    const api = stubApi({
      getFileShallow: () => Promise.reject(reason),
    });
    const file: PlannedFile = plannedFor("KEY1234567890abcd", "F", dir, {
      thumbnailUrl: null,
    });
    await expect(runThumbnailStep(makeCtx({ api }), file)).rejects.toThrow(
      DOMException,
    );
  });
});
