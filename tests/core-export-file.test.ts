/**
 * Tests for exportFile (src/core/export-file.ts): per-step failure isolation
 * and cancellation propagation.
 */

import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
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
import { createApi } from "../src/api/client.js";
import { createLimiter } from "../src/api/limiter.js";
import { exportFile } from "../src/core/export-file.js";
import { openManifest } from "../src/core/manifest.js";
import type { ExportContext, ManifestDoc, PlannedFile } from "../src/types.js";
import {
  makeCtx,
  plannedFor,
  RecordingReporter,
} from "./helpers/export-context.js";
import { FILE_KEYS } from "./mock-figma/fixtures.js";
import { type MockFigma, startMockFigma } from "./mock-figma/server.js";

let mock: MockFigma;
let outRoot: string;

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
  outRoot = await mkdtemp(path.join(tmpdir(), "fe-exportfile-"));
});
afterEach(async () => {
  await rm(outRoot, { recursive: true, force: true });
});

async function ctxWithManifest(
  overrides: { signal?: AbortSignal } = {},
): Promise<ExportContext> {
  // Wire the run signal into the API client too, mirroring production: aborting
  // the run cancels in-flight Figma API calls, not just downloads.
  const api = createApi({
    token: "ef-token-123456",
    baseUrl: mock.baseUrl,
    limiter: createLimiter({ rpm: 6000 }),
    ...(overrides.signal ? { signal: overrides.signal } : {}),
  });
  const manifest = await openManifest(outRoot);
  return makeCtx({
    api,
    manifest,
    report: new RecordingReporter(),
    ...(overrides.signal ? { signal: overrides.signal } : {}),
  });
}

function file(): PlannedFile {
  const dir = path.join(outRoot, "F-comp1234");
  return plannedFor(FILE_KEYS.components, "Components", dir, {
    thumbnailUrl: mock.cdnThumbUrl("ef"),
  });
}

async function readManifest(): Promise<ManifestDoc> {
  const raw = await readFile(path.join(outRoot, "manifest.json"), "utf8");
  return JSON.parse(raw) as ManifestDoc;
}

describe("exportFile — step isolation", () => {
  // Slow: the meta step exhausts the client's retry budget with real
  // exponential backoff (~7s) before failing. Generous timeout.
  it("meta failure does not block thumbnail or json", {
    timeout: 20_000,
  }, async () => {
    // meta 500s past the client's retry budget → meta step fails.
    mock.faults.times500("fileMeta", 99);
    const ctx = await ctxWithManifest();
    const f = file();
    const result = await exportFile(ctx, f);

    expect(result.artifacts.meta).toBe("failed");
    expect(result.artifacts.thumbnail).toBe("done");
    expect(result.artifacts.json).toBe("done");
    expect(result.errors.map((e) => e.step)).toEqual(["meta"]);

    // The other two artifacts exist on disk.
    await expect(
      stat(path.join(f.dir, "thumbnail.png")),
    ).resolves.toBeDefined();
    await expect(
      stat(path.join(f.dir, "document.json")),
    ).resolves.toBeDefined();
    // No meta.json was written.
    await expect(stat(path.join(f.dir, "meta.json"))).rejects.toThrow();

    // The manifest has NO meta entry (so a resume retries it) but has the others.
    const doc = await readManifest();
    const entry = doc.files[FILE_KEYS.components];
    expect(entry?.artifacts.meta).toBeUndefined();
    expect(entry?.artifacts.json).toBeDefined();
    expect(entry?.artifacts.thumbnail).toBeDefined();
  });
});

describe("exportFile — orphaned directory warning", () => {
  it("warns when a file is renamed and a collision with the new dir occurs", async () => {
    const ctx = await ctxWithManifest();
    const f = file();

    // First export: create the file in its original location.
    const { mkdir } = await import("node:fs/promises");
    await mkdir(f.dir, { recursive: true });
    await ctx.manifest.beginFile(f);

    // Simulate a rename by creating a new planned file with a different dir
    // but same key, with the new dir already existing.
    const { mkdir: mkdir2 } = await import("node:fs/promises");
    const newDir = path.join(outRoot, "F-renamed");
    await mkdir2(newDir, { recursive: true });
    const renamed = plannedFor(FILE_KEYS.components, "Components", newDir, {
      thumbnailUrl: mock.cdnThumbUrl("ef"),
    });

    const result = await exportFile(ctx, renamed);

    // Should complete successfully despite the orphaned dir.
    expect(result.artifacts.meta).toBe("done");
    expect(result.artifacts.thumbnail).toBe("done");
    expect(result.artifacts.json).toBe("done");

    // The reporter (RecordingReporter) should have recorded the orphaned dir warning.
    const reporter = ctx.report as RecordingReporter;
    expect(
      reporter.warns.some(
        (w) =>
          w.includes("orphaned directory") &&
          w.includes(f.dir) &&
          w.includes(newDir),
      ),
    ).toBe(true);
  });
});

describe("exportFile — cancellation", () => {
  it("rejects and writes no further artifacts when aborted before running", async () => {
    const ac = new AbortController();
    ac.abort(new DOMException("stop", "AbortError"));
    const ctx = await ctxWithManifest({ signal: ac.signal });
    const f = file();

    await expect(exportFile(ctx, f)).rejects.toThrow();

    // Nothing was produced.
    await expect(stat(path.join(f.dir, "meta.json"))).rejects.toThrow();
    await expect(stat(path.join(f.dir, "document.json"))).rejects.toThrow();
  });
});
