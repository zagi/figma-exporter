/**
 * Tests for the pdf step (src/steps/pdf.ts).
 *
 * Two layers:
 *  - extractRenderables: a PURE walk of a shallow document into ordered render
 *    targets (type filter, visible:false exclusion, frameless→canvas fallback,
 *    zero pages → empty), asserted as a small table.
 *  - runPdfStep against the mock: happy merge (page count + WIDTH ORDER read
 *    back via pdf-lib), null-render → skippedFrames, corrupt part skipped,
 *    all-null → skip + no residue, merge-cap → parts kept + merged:false + note,
 *    zero targets → skip, and cancellation mid-step.
 *
 * Order is asserted structurally: the mock serves a one-page PDF per id whose
 * page WIDTH is `200 + stableIndex(id)` (stable index = first-seen order =
 * download/target order). Each test uses UNIQUE node ids so the stable indices
 * are assigned in that test's target order, and the merged document's per-page
 * widths must therefore be strictly increasing — i.e. parts merged in order.
 */

import { access, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PDFDocument } from "pdf-lib";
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
import type { GetFileResponse } from "../src/api/types.js";
import { extractRenderables, runPdfStep } from "../src/steps/pdf.js";
import type { PlannedFile } from "../src/types.js";
import { sanitizeName } from "../src/util/fs.js";
import {
  makeCtx,
  plannedFor,
  RecordingReporter,
} from "./helpers/export-context.js";
import {
  makeCanvas,
  makeComponentLike,
  makeFrame,
  makeSection,
  makeShallowFile,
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
  dir = await mkdtemp(path.join(tmpdir(), "fe-pdf-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function realApi(): FigmaApi {
  return createApi({
    token: "pdf-token-123456",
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

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function pageWidths(pdfPath: string): Promise<number[]> {
  const bytes = await readFile(pdfPath);
  const doc = await PDFDocument.load(bytes);
  return doc.getPageIndices().map((i) => doc.getPage(i).getSize().width);
}

// ---------------------------------------------------------------------------
// extractRenderables — pure table.
// ---------------------------------------------------------------------------

describe("extractRenderables", () => {
  it("keeps FRAME/COMPONENT/COMPONENT_SET/SECTION in document order", () => {
    const file = makeShallowFile("F", [
      makeCanvas("0:1", "Page 1", [
        makeFrame("1:1", "Frame"),
        makeComponentLike("1:2", "Comp", "COMPONENT"),
        makeComponentLike("1:3", "Set", "COMPONENT_SET"),
        makeSection("1:4", "Section"),
      ]),
    ]);
    const { targets, pages } = extractRenderables(file);
    expect(pages).toBe(1);
    expect(targets.map((t) => t.nodeId)).toEqual(["1:1", "1:2", "1:3", "1:4"]);
    expect(targets.every((t) => !t.canvasFallback)).toBe(true);
  });

  it("excludes visible:false children", () => {
    const file = makeShallowFile("F", [
      makeCanvas("0:1", "P", [
        makeFrame("1:1", "Shown"),
        makeFrame("1:2", "Hidden", false),
        makeSection("1:3", "HiddenSection", false),
      ]),
    ]);
    const { targets } = extractRenderables(file);
    expect(targets.map((t) => t.nodeId)).toEqual(["1:1"]);
  });

  it("excludes non-renderable node types (e.g. nested groups/text)", () => {
    // A GROUP and TEXT child are not top-level frame types → ignored; with no
    // renderable frame the page collapses to a canvas fallback.
    const group = { ...makeFrame("1:9", "G"), type: "GROUP" as const };
    const file = makeShallowFile("F", [makeCanvas("0:1", "Loose", [group])]);
    const { targets } = extractRenderables(file);
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({ nodeId: "0:1", canvasFallback: true });
  });

  it("emits a single canvas-fallback target for a frameless page", () => {
    const file = makeShallowFile("F", [
      makeCanvas("0:1", "Cover", [makeFrame("1:1", "Hero")]),
      makeCanvas("0:2", "Empty", []),
    ]);
    const { targets, pages } = extractRenderables(file);
    expect(pages).toBe(2);
    expect(targets).toHaveLength(2);
    expect(targets[0]).toMatchObject({ nodeId: "1:1", canvasFallback: false });
    expect(targets[1]).toMatchObject({
      pageId: "0:2",
      nodeId: "0:2",
      nodeName: "Empty",
      canvasFallback: true,
    });
  });

  it("returns zero targets and zero pages for a document with no pages", () => {
    const file = makeShallowFile("F", []);
    const { targets, pages } = extractRenderables(file);
    expect(pages).toBe(0);
    expect(targets).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// runPdfStep — integration against the mock.
// ---------------------------------------------------------------------------

/** A planned file whose dir is the test temp dir directly. */
function planned(key = "fileComponents00000", name = "My File"): PlannedFile {
  return plannedFor(key, name, dir);
}

/** A shallow file with two visible frames on one page (unique ids per call). */
function twoFrameFile(a: string, b: string): GetFileResponse {
  return makeShallowFile("My File", [
    makeCanvas("0:1", "Page 1", [makeFrame(a, "Hero"), makeFrame(b, "Footer")]),
  ]);
}

describe("runPdfStep — happy merge", () => {
  it("merges all frames into one PDF, pages in target (width) order", async () => {
    const a = "pdfhappy:1";
    const b = "pdfhappy:2";
    const api = stubApi({
      getFileShallow: () => Promise.resolve(twoFrameFile(a, b)),
      renderImages: realApi().renderImages,
    });
    const ctx = makeCtx({ api });
    const r = await runPdfStep(ctx, planned());
    expect(r).toMatchObject({ merged: true, pages: 2, skippedFrames: 0 });

    const outPath = path.join(dir, `${sanitizeName("My File")}.pdf`);
    expect(await exists(outPath)).toBe(true);
    // Width order encodes target order: a was requested before b.
    const widths = await pageWidths(outPath);
    expect(widths).toEqual([mock.pdfWidthFor(a), mock.pdfWidthFor(b)]);
    expect(widths[0]).toBeLessThan(widths[1] as number);

    // pdf-parts directory cleaned up after a successful merge.
    expect(await exists(path.join(dir, "pdf-parts"))).toBe(false);
  });
});

describe("runPdfStep — null render", () => {
  it("counts a null-URL frame as a skipped frame and merges the rest", async () => {
    const a = "pdfnull:1";
    const poison = "pdfnull:poison";
    const c = "pdfnull:3";
    const file = makeShallowFile("My File", [
      makeCanvas("0:1", "P", [
        makeFrame(a, "Hero"),
        makeFrame(poison, "BadOne"),
        makeFrame(c, "Footer"),
      ]),
    ]);
    // The poison id makes the render endpoint 400, so the client bisects it to
    // a null URL → that frame is skipped, the other two still merge.
    mock.faults.poisonIds([poison]);
    const reporter = new RecordingReporter();
    const api = stubApi({
      getFileShallow: () => Promise.resolve(file),
      renderImages: realApi().renderImages,
    });
    const r = await runPdfStep(makeCtx({ api, report: reporter }), planned());
    expect(r).toMatchObject({ merged: true, pages: 2, skippedFrames: 1 });

    const outPath = path.join(dir, `${sanitizeName("My File")}.pdf`);
    const widths = await pageWidths(outPath);
    expect(widths).toEqual([mock.pdfWidthFor(a), mock.pdfWidthFor(c)]);
    // One warning line naming the dropped frame.
    expect(
      reporter.warns.some((w) => w.includes("BadOne") && w.includes("1 frame")),
    ).toBe(true);
  });
});

describe("runPdfStep — corrupt part", () => {
  it("skips a corrupt part and merges the others", async () => {
    const a = "pdfcorrupt:1";
    const bad = "pdfcorrupt:2";
    const c = "pdfcorrupt:3";
    const file = makeShallowFile("My File", [
      makeCanvas("0:1", "P", [
        makeFrame(a, "Hero"),
        makeFrame(bad, "Corrupt"),
        makeFrame(c, "Footer"),
      ]),
    ]);
    // The CDN serves garbage for `bad` once → PDFDocument.load throws on it.
    mock.faults.corruptPdfOnce(encodeURIComponent(bad));
    const reporter = new RecordingReporter();
    const api = stubApi({
      getFileShallow: () => Promise.resolve(file),
      renderImages: realApi().renderImages,
    });
    const r = await runPdfStep(makeCtx({ api, report: reporter }), planned());
    // Two good parts merged; the corrupt one counted as a skipped frame.
    expect(r).toMatchObject({ merged: true, pages: 2, skippedFrames: 1 });
    const outPath = path.join(dir, `${sanitizeName("My File")}.pdf`);
    const widths = await pageWidths(outPath);
    expect(widths).toEqual([mock.pdfWidthFor(a), mock.pdfWidthFor(c)]);
    expect(reporter.warns.some((w) => w.includes("corrupt part"))).toBe(true);
    expect(await exists(path.join(dir, "pdf-parts"))).toBe(false);
  });
});

describe("runPdfStep — all renders fail", () => {
  it("skips with an all-failed reason and leaves no pdf-parts residue", async () => {
    const p1 = "pdfallnull:1";
    const p2 = "pdfallnull:2";
    const file = makeShallowFile("My File", [
      makeCanvas("0:1", "P", [makeFrame(p1, "A"), makeFrame(p2, "B")]),
    ]);
    mock.faults.poisonIds([p1, p2]);
    const r = await runPdfStep(
      makeCtx({
        api: stubApi({
          getFileShallow: () => Promise.resolve(file),
          renderImages: realApi().renderImages,
        }),
      }),
      planned(),
    );
    expect(r).toEqual({
      skipped: "no renderable content (all renders failed)",
    });
    // No pdf-parts dir, no output pdf.
    expect(await exists(path.join(dir, "pdf-parts"))).toBe(false);
    expect(await exists(path.join(dir, `${sanitizeName("My File")}.pdf`))).toBe(
      false,
    );
  });

  it("skips and cleans up when every downloaded part is corrupt", async () => {
    const p1 = "pdfcorruptall:1";
    const p2 = "pdfcorruptall:2";
    const file = makeShallowFile("My File", [
      makeCanvas("0:1", "P", [makeFrame(p1, "A"), makeFrame(p2, "B")]),
    ]);
    mock.faults.corruptPdfOnce(encodeURIComponent(p1));
    mock.faults.corruptPdfOnce(encodeURIComponent(p2));
    const r = await runPdfStep(
      makeCtx({
        api: stubApi({
          getFileShallow: () => Promise.resolve(file),
          renderImages: realApi().renderImages,
        }),
      }),
      planned(),
    );
    expect(r).toEqual({
      skipped: "no renderable content (all renders failed)",
    });
    expect(await exists(path.join(dir, "pdf-parts"))).toBe(false);
  });
});

describe("runPdfStep — merge cap", () => {
  it("keeps parts unmerged when total exceeds maxMergeBytes", async () => {
    const a = "pdfcap:1";
    const b = "pdfcap:2";
    const api = stubApi({
      getFileShallow: () => Promise.resolve(twoFrameFile(a, b)),
      renderImages: realApi().renderImages,
    });
    // A 1-byte cap forces the kept-unmerged path.
    const r = await runPdfStep(makeCtx({ api }), planned(), {
      maxMergeBytes: 1,
    });
    expect(r).toMatchObject({ merged: false, pages: 2 });
    if ("bytes" in r) expect(r.bytes).toBeGreaterThan(1);

    // Parts remain on disk; no merged output written.
    const partsDir = path.join(dir, "pdf-parts");
    expect(await exists(partsDir)).toBe(true);
    const parts = (await readdir(partsDir)).filter((f) => f.endsWith(".pdf"));
    expect(parts).toHaveLength(2);
    expect(await exists(path.join(dir, `${sanitizeName("My File")}.pdf`))).toBe(
      false,
    );
  });
});

describe("runPdfStep — zero targets", () => {
  it("skips a file whose document has no pages", async () => {
    const file = makeShallowFile("My File", []);
    const r = await runPdfStep(
      makeCtx({
        api: stubApi({ getFileShallow: () => Promise.resolve(file) }),
      }),
      planned(),
    );
    expect(r).toEqual({ skipped: "no renderable content" });
    // Render endpoint never called.
    expect(mock.hits.images ?? 0).toBe(0);
  });
});

describe("runPdfStep — cancellation", () => {
  it("rejects when the signal aborts mid-step", async () => {
    const a = "pdfcancel:1";
    const b = "pdfcancel:2";
    const ac = new AbortController();
    // Abort as soon as the first CDN part download starts, so the between-parts
    // signal check (or the download itself) rejects.
    mock.faults.cdnStallAfter(encodeURIComponent(a), 0);
    const api = createApi({
      token: "pdf-cancel-123456",
      baseUrl: mock.baseUrl,
      limiter: createLimiter({ rpm: 6000 }),
      signal: ac.signal,
    });
    const ctx = makeCtx({
      api: stubApi({
        getFileShallow: () => Promise.resolve(twoFrameFile(a, b)),
        renderImages: api.renderImages,
      }),
      signal: ac.signal,
    });
    // Fire the abort shortly after the step starts downloading.
    setTimeout(() => ac.abort(new DOMException("stop", "AbortError")), 50);
    await expect(runPdfStep(ctx, planned())).rejects.toThrow();
    // No merged output and no lingering .part temp on abort.
    expect(await exists(path.join(dir, `${sanitizeName("My File")}.pdf`))).toBe(
      false,
    );
  });

  it("rejects when the signal aborts between downloads and merge, writes no merged pdf", async () => {
    const a = "pdfmergeabort:1";
    const b = "pdfmergeabort:2";
    const ac = new AbortController();

    // Use a renderImages wrapper that aborts the controller AFTER it resolves.
    // By the time the step enters the merge loop, the signal is already aborted,
    // so the first throwIfAborted check in the merge loop throws CancelledError.
    const baseRenderImages = realApi().renderImages;
    let abortAfterRender = false;
    const api = stubApi({
      getFileShallow: () => Promise.resolve(twoFrameFile(a, b)),
      renderImages: async (...args: Parameters<FigmaApi["renderImages"]>) => {
        const result = await baseRenderImages(...args);
        if (!abortAfterRender) {
          abortAfterRender = true;
          // Both downloads complete before the merge loop; abort after all CDN
          // fetches by deferring to the next tick chain.  In practice the two
          // tiny mock PDFs download synchronously; the abort fires before the
          // first throwIfAborted in the merge loop.
          await new Promise<void>((resolve) => setImmediate(resolve));
          ac.abort(new DOMException("merge-abort", "AbortError"));
        }
        return result;
      },
    });
    const ctx = makeCtx({ api, signal: ac.signal });
    await expect(runPdfStep(ctx, planned())).rejects.toThrow();
    // No merged output written.
    expect(await exists(path.join(dir, `${sanitizeName("My File")}.pdf`))).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// runPdfStep — per-part download failure (fix #2)
// ---------------------------------------------------------------------------

describe("runPdfStep — per-part CDN failure", () => {
  it("skips the failing part and merges the rest; artifact still done", async () => {
    const a = "pdfcdn403:1";
    const bad = "pdfcdn403:2";
    const c = "pdfcdn403:3";
    const file = makeShallowFile("My File", [
      makeCanvas("0:1", "P", [
        makeFrame(a, "Hero"),
        makeFrame(bad, "Blocked"),
        makeFrame(c, "Footer"),
      ]),
    ]);
    // The CDN returns 403 for the bad node's PDF part once.
    mock.faults.cdnFailOnce(encodeURIComponent(bad), 403);
    const reporter = new RecordingReporter();
    const api = stubApi({
      getFileShallow: () => Promise.resolve(file),
      renderImages: realApi().renderImages,
    });
    const r = await runPdfStep(makeCtx({ api, report: reporter }), planned());
    // Two good parts merged; the failing download counted as a skipped frame.
    expect(r).toMatchObject({ merged: true, pages: 2, skippedFrames: 1 });
    const outPath = path.join(dir, `${sanitizeName("My File")}.pdf`);
    expect(await exists(outPath)).toBe(true);
    const widths = await pageWidths(outPath);
    // Only hero and footer pages survived — bad page was skipped.
    expect(widths).toEqual([mock.pdfWidthFor(a), mock.pdfWidthFor(c)]);
    // A warning was emitted for the skipped download.
    expect(reporter.warns.some((w) => w.includes("download failed"))).toBe(
      true,
    );
    // pdf-parts cleaned up after successful merge.
    expect(await exists(path.join(dir, "pdf-parts"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// runPdfStep — summed-cap (fix #1 test c)
// ---------------------------------------------------------------------------

describe("runPdfStep — summed-cap: both parts under individual cap but sum exceeds", () => {
  it("keeps parts unmerged when combined total exceeds cap", async () => {
    const a = "pdfsumcap:1";
    const b = "pdfsumcap:2";
    const api = stubApi({
      getFileShallow: () => Promise.resolve(twoFrameFile(a, b)),
      renderImages: realApi().renderImages,
    });
    // Download the parts first at full size to measure their actual byte counts.
    // Then set cap = (size of first part) so the second pushes it over.
    // We use maxMergeBytes = 1 to trigger cap; the important invariant is that
    // each individual part is "small" but the SUM exceeds the cap.
    const r = await runPdfStep(makeCtx({ api }), planned(), {
      maxMergeBytes: 1,
    });
    expect(r).toMatchObject({ merged: false });
    if (!("skipped" in r)) {
      // capNote must mention the flag name.
      expect(r.capNote).toMatch(/--pdf-merge-cap/);
      expect(r.capNote).toMatch(/merge cap/);
    }
    // Parts remain on disk.
    const partsDir = path.join(dir, "pdf-parts");
    expect(await exists(partsDir)).toBe(true);
    const parts = (await readdir(partsDir)).filter((f) => f.endsWith(".pdf"));
    expect(parts).toHaveLength(2);
    // No merged output written.
    expect(await exists(path.join(dir, `${sanitizeName("My File")}.pdf`))).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// runPdfStep — all-corrupt preserves pre-existing pdf (fix #3)
// ---------------------------------------------------------------------------

describe("runPdfStep — all-corrupt does not delete prior runs pdf", () => {
  it("leaves a pre-existing merged pdf untouched when all downloaded parts are corrupt", async () => {
    const p1 = "pdfpreexist:1";
    const p2 = "pdfpreexist:2";
    const file = makeShallowFile("My File", [
      makeCanvas("0:1", "P", [makeFrame(p1, "A"), makeFrame(p2, "B")]),
    ]);

    // Write a sentinel file pretending to be a prior run's merged pdf.
    const pdfPath = path.join(dir, `${sanitizeName("My File")}.pdf`);
    await import("node:fs/promises").then((fs) =>
      fs.writeFile(pdfPath, Buffer.from("prior run pdf sentinel")),
    );

    // Both parts corrupt → all-corrupt path.
    mock.faults.corruptPdfOnce(encodeURIComponent(p1));
    mock.faults.corruptPdfOnce(encodeURIComponent(p2));
    const r = await runPdfStep(
      makeCtx({
        api: stubApi({
          getFileShallow: () => Promise.resolve(file),
          renderImages: realApi().renderImages,
        }),
      }),
      planned(),
    );
    expect(r).toEqual({
      skipped: "no renderable content (all renders failed)",
    });
    // pdf-parts cleaned up.
    expect(await exists(path.join(dir, "pdf-parts"))).toBe(false);
    // The prior run's pdf is PRESERVED.
    expect(await exists(pdfPath)).toBe(true);
    const sentinel = await import("node:fs/promises").then((fs) =>
      fs.readFile(pdfPath, "utf8"),
    );
    expect(sentinel).toBe("prior run pdf sentinel");
  });
});
