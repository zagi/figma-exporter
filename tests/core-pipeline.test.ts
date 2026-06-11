/**
 * End-to-end pipeline tests (src/core/pipeline.ts) against the mock Figma
 * server, writing into a real mkdtemp output root.
 *
 * Covers: a full happy run (directory tree, manifest, no errors.log), an
 * incremental rerun (everything "fresh", zero further API hits), a
 * last_modified bump re-exporting just that file, --force redoing everything,
 * and a single failing file producing a redacted errors.log without blocking
 * the others.
 */

import { access, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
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
import { openManifest } from "../src/core/manifest.js";
import { runExport } from "../src/core/pipeline.js";
import { buildPlan } from "../src/core/plan.js";
import type {
  DiscoveredFile,
  DiscoveredTree,
  ExportContext,
  ManifestDoc,
} from "../src/types.js";
import { defaultOptions, RecordingReporter } from "./helpers/export-context.js";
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
  outRoot = await mkdtemp(path.join(tmpdir(), "fe-pipeline-"));
});
afterEach(async () => {
  await rm(outRoot, { recursive: true, force: true });
});

function df(
  key: string,
  name: string,
  thumbToken: string,
  lastModified = "2026-01-01T00:00:00Z",
): DiscoveredFile {
  return {
    key,
    name,
    thumbnailUrl: mock.cdnThumbUrl(thumbToken),
    lastModified,
    lastModifiedSource: "listing",
    team: { id: "team-1", name: "Design" },
    project: { id: "proj-1", name: "Core" },
  };
}

/** A two-file tree under one team/project. */
function twoFileTree(lm1?: string): DiscoveredTree {
  return {
    teams: [
      {
        id: "team-1",
        name: "Design",
        projects: [
          {
            id: "proj-1",
            name: "Core",
            files: [
              df(FILE_KEYS.components, "Components", "t-comp", lm1),
              df(FILE_KEYS.tokens, "Tokens", "t-tok"),
            ],
          },
        ],
      },
    ],
    directFiles: [],
    warnings: [],
  };
}

async function freshCtx(
  opts: Partial<ReturnType<typeof defaultOptions>> = {},
): Promise<{ ctx: ExportContext; reporter: RecordingReporter }> {
  const api = createApi({
    token: "pipe-token-123456",
    baseUrl: mock.baseUrl,
    limiter: createLimiter({ rpm: 6000 }),
  });
  const manifest = await openManifest(outRoot);
  const reporter = new RecordingReporter();
  const ctx: ExportContext = {
    api,
    opts: defaultOptions({ out: outRoot, ...opts }),
    manifest,
    report: reporter,
  };
  return { ctx, reporter };
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function readManifest(): Promise<ManifestDoc> {
  const raw = await readFile(path.join(outRoot, "manifest.json"), "utf8");
  return JSON.parse(raw) as ManifestDoc;
}

const COMP_DIR = () =>
  path.join(
    outRoot,
    "Design",
    "Core",
    `Components-${FILE_KEYS.components.slice(0, 8)}`,
  );
const TOK_DIR = () =>
  path.join(
    outRoot,
    "Design",
    "Core",
    `Tokens-${FILE_KEYS.tokens.slice(0, 8)}`,
  );

describe("pipeline — happy run", () => {
  it("produces the full tree, a populated manifest, and no errors.log", async () => {
    const plan = buildPlan(twoFileTree(), "all", outRoot);
    const { ctx } = await freshCtx();
    const results = await runExport(plan, ctx);

    expect(results).toHaveLength(2);
    // Results are in plan order.
    expect(results.map((r) => r.key)).toEqual([
      FILE_KEYS.components,
      FILE_KEYS.tokens,
    ]);

    for (const dir of [COMP_DIR(), TOK_DIR()]) {
      expect(await exists(path.join(dir, "meta.json"))).toBe(true);
      expect(await exists(path.join(dir, "thumbnail.png"))).toBe(true);
      expect(await exists(path.join(dir, "document.json"))).toBe(true);
    }

    // Manifest records both files with all three artifacts.
    const doc = await readManifest();
    expect(Object.keys(doc.files).sort()).toEqual(
      [FILE_KEYS.components, FILE_KEYS.tokens].sort(),
    );
    const comp = doc.files[FILE_KEYS.components];
    expect(comp?.artifacts.meta).toBeDefined();
    expect(comp?.artifacts.thumbnail).toBeDefined();
    expect(comp?.artifacts.json).toBeDefined();

    // No errors → no errors.log.
    expect(await exists(path.join(outRoot, "errors.log"))).toBe(false);

    // Every artifact reported as "done".
    for (const r of results) {
      expect(r.artifacts.meta).toBe("done");
      expect(r.artifacts.thumbnail).toBe("done");
      expect(r.artifacts.json).toBe("done");
    }
  });
});

describe("pipeline — incremental rerun", () => {
  it("marks everything fresh and makes zero further API calls", async () => {
    const plan = buildPlan(twoFileTree(), "all", outRoot);
    const run1 = await freshCtx();
    await runExport(plan, run1.ctx);

    // Snapshot API hit counts after the first run.
    const fileHits1 = mock.hits.file ?? 0;
    const metaHits1 = mock.hits.fileMeta ?? 0;
    expect(fileHits1).toBeGreaterThan(0);
    expect(metaHits1).toBeGreaterThan(0);

    // Second run with a fresh manifest handle over the SAME output root.
    const run2 = await freshCtx();
    const results = await runExport(plan, run2.ctx);

    for (const r of results) {
      expect(r.artifacts.meta).toBe("fresh");
      expect(r.artifacts.thumbnail).toBe("fresh");
      expect(r.artifacts.json).toBe("fresh");
    }
    // No additional API hits on the json/meta routes.
    expect(mock.hits.file ?? 0).toBe(fileHits1);
    expect(mock.hits.fileMeta ?? 0).toBe(metaHits1);
  });
});

describe("pipeline — last_modified bump", () => {
  it("re-exports only the file whose lastModified changed", async () => {
    const plan1 = buildPlan(twoFileTree(), "all", outRoot);
    await runExport(plan1, (await freshCtx()).ctx);

    const fileHits1 = mock.hits.file ?? 0;

    // Bump only Components' lastModified.
    const plan2 = buildPlan(
      twoFileTree("2026-12-31T00:00:00Z"),
      "all",
      outRoot,
    );
    const results = await runExport(plan2, (await freshCtx()).ctx);

    const comp = results.find((r) => r.key === FILE_KEYS.components);
    const tok = results.find((r) => r.key === FILE_KEYS.tokens);
    // Components re-exported (json done again); Tokens stays fresh.
    expect(comp?.artifacts.json).toBe("done");
    expect(tok?.artifacts.json).toBe("fresh");
    // Exactly one more hit on the file (document) route — for Components only.
    expect((mock.hits.file ?? 0) - fileHits1).toBe(1);
  });
});

describe("pipeline — force", () => {
  it("redoes every artifact regardless of the manifest", async () => {
    const plan = buildPlan(twoFileTree(), "all", outRoot);
    await runExport(plan, (await freshCtx()).ctx);
    const fileHits1 = mock.hits.file ?? 0;

    const results = await runExport(
      plan,
      (await freshCtx({ force: true })).ctx,
    );
    for (const r of results) {
      expect(r.artifacts.meta).toBe("done");
      expect(r.artifacts.thumbnail).toBe("done");
      expect(r.artifacts.json).toBe("done");
    }
    // Both documents fetched again.
    expect((mock.hits.file ?? 0) - fileHits1).toBe(2);
  });
});

describe("pipeline — pdf step", () => {
  it("produces one {File}.pdf per file when pdf is enabled", async () => {
    const plan = buildPlan(twoFileTree(), "all", outRoot);
    const { ctx } = await freshCtx({ pdf: true });
    const results = await runExport(plan, ctx);

    for (const r of results) {
      expect(r.artifacts.pdf).toBe("done");
    }
    // fileShallowFixture → 2 visible frames on page 1 + 1 canvas-fallback page.
    expect(await exists(path.join(COMP_DIR(), "Components.pdf"))).toBe(true);
    expect(await exists(path.join(TOK_DIR(), "Tokens.pdf"))).toBe(true);
    // Parts directory cleaned up after merge.
    expect(await exists(path.join(COMP_DIR(), "pdf-parts"))).toBe(false);

    // Manifest records the pdf with its relative path for freshness.
    const doc = await readManifest();
    expect(doc.files[FILE_KEYS.components]?.artifacts.pdf?.path).toBe(
      "Components.pdf",
    );
  });

  it("treats the pdf as fresh on rerun with zero further images calls", async () => {
    const plan = buildPlan(twoFileTree(), "all", outRoot);
    await runExport(plan, (await freshCtx({ pdf: true })).ctx);

    const imagesHits1 = mock.hits.images ?? 0;
    expect(imagesHits1).toBeGreaterThan(0);

    const results = await runExport(plan, (await freshCtx({ pdf: true })).ctx);
    for (const r of results) {
      expect(r.artifacts.pdf).toBe("fresh");
    }
    // No further render calls on the rerun.
    expect(mock.hits.images ?? 0).toBe(imagesHits1);
  });

  it("writes no pdf and makes no images calls when pdf is disabled", async () => {
    const plan = buildPlan(twoFileTree(), "all", outRoot);
    const results = await runExport(plan, (await freshCtx({ pdf: false })).ctx);
    for (const r of results) {
      expect(r.artifacts.pdf).toBeUndefined();
    }
    expect(await exists(path.join(COMP_DIR(), "Components.pdf"))).toBe(false);
    // The render endpoint was never hit (thumbnails use listing URLs here).
    expect(mock.hits.images ?? 0).toBe(0);
  });

  it("records the pdf's relative path for freshness", async () => {
    // The recorded-path freshness mechanism itself (incl. surviving a directory
    // rename) is covered at the manifest level in core-manifest.test.ts; here we
    // just confirm the pipeline records the path the manifest needs.
    await runExport(
      buildPlan(twoFileTree(), "all", outRoot),
      (await freshCtx({ pdf: true })).ctx,
    );
    const doc = await readManifest();
    expect(doc.files[FILE_KEYS.components]?.artifacts.pdf?.path).toBe(
      "Components.pdf",
    );
    expect(doc.files[FILE_KEYS.tokens]?.artifacts.pdf?.path).toBe("Tokens.pdf");
  });
});

describe("pipeline — one failing file", () => {
  // Slow: both files' meta steps exhaust the client retry budget with real
  // exponential backoff (~7s each, concurrent). Generous timeout.
  it("writes a redacted errors.log and still completes the other file", {
    timeout: 20_000,
  }, async () => {
    const plan = buildPlan(twoFileTree(), "all", outRoot);
    // Fail the meta route for the whole run so BOTH files' meta steps fail past
    // the client's retry budget. The json + thumbnail steps must still complete,
    // and errors.log must carry one redacted line per failed step.
    mock.faults.times500("fileMeta", 999);

    const results = await runExport(plan, (await freshCtx()).ctx);

    // Both files: meta failed, json + thumbnail done.
    for (const r of results) {
      expect(r.artifacts.meta).toBe("failed");
      expect(r.artifacts.json).toBe("done");
      expect(r.artifacts.thumbnail).toBe("done");
    }

    // errors.log exists with one line per failed step, messages redacted.
    const logPath = path.join(outRoot, "errors.log");
    expect(await exists(logPath)).toBe(true);
    const log = await readFile(logPath, "utf8");
    const lines = log.trim().split("\n");
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      const cols = line.split("\t");
      // ISO, key, name, step, message
      expect(cols).toHaveLength(5);
      expect(cols[3]).toBe("meta");
      // The token never leaks into the log.
      expect(line).not.toContain("pipe-token-123456");
    }

    // The other artifacts exist on disk for both files.
    for (const dir of [COMP_DIR(), TOK_DIR()]) {
      expect(await exists(path.join(dir, "document.json"))).toBe(true);
      expect(await exists(path.join(dir, "thumbnail.png"))).toBe(true);
      expect(await exists(path.join(dir, "meta.json"))).toBe(false);
    }
  });
});

describe("pipeline — assets step", () => {
  it("produces assets/images/*.png when assets is enabled", async () => {
    const plan = buildPlan(twoFileTree(), "all", outRoot);
    const { ctx } = await freshCtx({ assets: true });
    const results = await runExport(plan, ctx);

    for (const r of results) {
      expect(r.artifacts.assets).toBe("done");
    }

    // The mock fills route serves IMAGE_FILL_REFS under /cdn/png/ and /cdn/raw/png/.
    // Both should be downloaded and sniffed to .png.
    for (const fileDir of [COMP_DIR(), TOK_DIR()]) {
      const assetsDir = path.join(fileDir, "assets", "images");
      expect(await exists(assetsDir)).toBe(true);
      const files = (await readdir(assetsDir)).filter((f) =>
        f.endsWith(".png"),
      );
      expect(files.length).toBeGreaterThan(0);
    }

    // imageFills endpoint was called (once per file).
    expect(mock.hits.imageFills ?? 0).toBeGreaterThan(0);
  });

  it("treats assets as fresh on rerun with zero further imageFills calls", async () => {
    const plan = buildPlan(twoFileTree(), "all", outRoot);
    await runExport(plan, (await freshCtx({ assets: true })).ctx);

    const fillsHits1 = mock.hits.imageFills ?? 0;
    expect(fillsHits1).toBeGreaterThan(0);

    const results = await runExport(
      plan,
      (await freshCtx({ assets: true })).ctx,
    );
    for (const r of results) {
      expect(r.artifacts.assets).toBe("fresh");
    }
    // No further imageFills calls on the rerun.
    expect(mock.hits.imageFills ?? 0).toBe(fillsHits1);
  });

  it("writes no assets dir and makes no imageFills calls when assets is disabled", async () => {
    const plan = buildPlan(twoFileTree(), "all", outRoot);
    const results = await runExport(
      plan,
      (await freshCtx({ assets: false })).ctx,
    );
    for (const r of results) {
      expect(r.artifacts.assets).toBeUndefined();
    }
    expect(await exists(path.join(COMP_DIR(), "assets"))).toBe(false);
    expect(mock.hits.imageFills ?? 0).toBe(0);
  });
});

describe("pipeline — sweep + cancellation", () => {
  it("removes leftover .part-* files at start (reported)", async () => {
    // Drop a stray part file under the output root before running.
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(outRoot, { recursive: true });
    await writeFile(
      path.join(outRoot, "stale.json.part-1234-abcdef01"),
      "junk",
    );

    const plan = buildPlan(twoFileTree(), "all", outRoot);
    const { ctx, reporter } = await freshCtx();
    await runExport(plan, ctx);

    expect(
      await exists(path.join(outRoot, "stale.json.part-1234-abcdef01")),
    ).toBe(false);
    expect(reporter.warns.some((w) => w.includes("leftover temp file"))).toBe(
      true,
    );
  });

  it("throws CancelledError when the signal aborts before the run", async () => {
    const plan = buildPlan(twoFileTree(), "all", outRoot);
    const ac = new AbortController();
    const { ctx } = await freshCtx();
    const cancelledCtx: ExportContext = { ...ctx, signal: ac.signal };
    ac.abort();
    await expect(runExport(plan, cancelledCtx)).rejects.toMatchObject({
      name: "CancelledError",
    });
  });
});

describe("pipeline — disk full aborts the run (F20)", () => {
  // ENOSPC mid-run is fatal: runExport rejects with CliError(2). The drain
  // contract guarantees the OTHER file's in-flight work settles BEFORE the
  // rejection surfaces — we assert the non-failing file's artifacts landed on
  // disk even though the run as a whole rejected.
  it("rejects CliError(2) while letting other files' work settle first", async () => {
    const plan = buildPlan(twoFileTree(), "all", outRoot);
    const failKey = plan[0]?.key as string;
    const okKey = plan[1]?.key as string;
    const { ctx } = await freshCtx();

    // Make ONLY the failing file's first markDone throw ENOSPC; the other file
    // uses the real manifest and completes normally.
    const realMarkDone = ctx.manifest.markDone.bind(ctx.manifest);
    const failedOnce = new Set<string>();
    ctx.manifest.markDone = async (key, kind, info) => {
      if (key === failKey && !failedOnce.has(key)) {
        failedOnce.add(key);
        throw Object.assign(new Error("write failed"), { code: "ENOSPC" });
      }
      return realMarkDone(key, kind, info);
    };

    await expect(runExport(plan, ctx)).rejects.toMatchObject({
      name: "CliError",
      exitCode: 2,
    });

    // The OK file's work drained: its document.json exists on disk. (relDir maps
    // to a Design/Core/<Name>-<key8> dir; resolve it from the plan.)
    const okDir = plan.find((f) => f.key === okKey)?.dir as string;
    expect(await exists(path.join(okDir, "document.json"))).toBe(true);
  });
});
