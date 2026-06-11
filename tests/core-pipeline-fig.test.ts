/**
 * Two-lane pipeline tests for the FIG lane (src/core/pipeline.ts) using a
 * FakeFigDownloader — playwright is NEVER imported here.
 *
 * Covers: fig artifacts done + manifest path recorded + .fig content from the
 * fake; rerun → fig fresh (fake not called again); fig disabled → fake never
 * constructed; REST completes even when every downloadFig rejects (isolation);
 * FigAuthError on file 2 of 3 → files 2+3 fig failed with login guidance, file 1
 * fig done, REST unaffected, single warn; lane calls downloadFig once per file
 * (retry lives inside the real downloader, not the lane); cancellation mid-lane;
 * downloader.close() called exactly once incl. on failure.
 */

import { access, mkdtemp, readFile, rm } from "node:fs/promises";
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
import { FigAuthError, type FigDownloader } from "../src/fig/downloader.js";
import type {
  DiscoveredFile,
  DiscoveredTree,
  ExportContext,
  ManifestDoc,
} from "../src/types.js";
import { defaultOptions, RecordingReporter } from "./helpers/export-context.js";
import { FakeFigDownloader } from "./helpers/fake-fig.js";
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
  outRoot = await mkdtemp(path.join(tmpdir(), "fe-fig-"));
});
afterEach(async () => {
  await rm(outRoot, { recursive: true, force: true });
});

function df(key: string, name: string, thumbToken: string): DiscoveredFile {
  return {
    key,
    name,
    thumbnailUrl: mock.cdnThumbUrl(thumbToken),
    lastModified: "2026-01-01T00:00:00Z",
    lastModifiedSource: "listing",
    team: { id: "team-1", name: "Design" },
    project: { id: "proj-1", name: "Core" },
  };
}

/** A tree of `n` files (1–3) under one team/project. */
function tree(n: number): DiscoveredTree {
  const files = [
    df(FILE_KEYS.components, "Components", "t-comp"),
    df(FILE_KEYS.tokens, "Tokens", "t-tok"),
    df(FILE_KEYS.landing, "Landing", "t-land"),
  ].slice(0, n);
  return {
    teams: [
      {
        id: "team-1",
        name: "Design",
        projects: [{ id: "proj-1", name: "Core", files }],
      },
    ],
    directFiles: [],
    warnings: [],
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

async function readManifest(): Promise<ManifestDoc> {
  const raw = await readFile(path.join(outRoot, "manifest.json"), "utf8");
  return JSON.parse(raw) as ManifestDoc;
}

/** Build a fig-enabled ctx whose factory hands back the given fake (memoized). */
async function figCtx(
  fake: FigDownloader | undefined,
  opts: Partial<ReturnType<typeof defaultOptions>> = {},
): Promise<{ ctx: ExportContext; reporter: RecordingReporter }> {
  const api = createApi({
    token: "fig-token-123456",
    baseUrl: mock.baseUrl,
    limiter: createLimiter({ rpm: 6000 }),
  });
  const manifest = await openManifest(outRoot);
  const reporter = new RecordingReporter();
  const ctx: ExportContext = {
    api,
    opts: defaultOptions({ out: outRoot, fig: true, ...opts }),
    manifest,
    report: reporter,
    ...(fake ? { fig: async () => fake } : {}),
  };
  return { ctx, reporter };
}

const dirOf = (name: string, key: string) =>
  path.join(outRoot, "Design", "Core", `${name}-${key.slice(0, 8)}`);

describe("fig lane — happy path", () => {
  it("downloads .fig per file, records the manifest path, writes fake content", async () => {
    const fake = new FakeFigDownloader();
    const plan = buildPlan(tree(2), "all", outRoot);
    const { ctx } = await figCtx(fake);
    const results = await runExport(plan, ctx);

    for (const r of results) {
      expect(r.artifacts.fig).toBe("done");
    }

    // .fig files exist with the fake's content.
    const compFig = path.join(
      dirOf("Components", FILE_KEYS.components),
      "Components.fig",
    );
    const tokFig = path.join(dirOf("Tokens", FILE_KEYS.tokens), "Tokens.fig");
    expect(await exists(compFig)).toBe(true);
    expect(await readFile(compFig, "utf8")).toBe(
      `fig-kiwi:${FILE_KEYS.components}`,
    );
    expect(await exists(tokFig)).toBe(true);

    // Manifest records the .fig path for freshness.
    const doc = await readManifest();
    expect(doc.files[FILE_KEYS.components]?.artifacts.fig?.path).toBe(
      "Components.fig",
    );
    expect(doc.files[FILE_KEYS.tokens]?.artifacts.fig?.path).toBe("Tokens.fig");

    // downloadFig called exactly once per file (retry lives in the real downloader).
    expect(fake.downloadCallCounts[FILE_KEYS.components]).toBe(1);
    expect(fake.downloadCallCounts[FILE_KEYS.tokens]).toBe(1);

    // close() called exactly once (in the finally).
    expect(fake.closeCalls).toBe(1);
  });
});

describe("fig lane — freshness", () => {
  it("treats fig as fresh on rerun; the fake is not called again", async () => {
    const fake1 = new FakeFigDownloader();
    const plan = buildPlan(tree(2), "all", outRoot);
    await runExport(plan, (await figCtx(fake1)).ctx);
    expect(fake1.downloadCalls.length).toBe(2);

    // Rerun with a fresh fake — should NOT be asked to download anything.
    const fake2 = new FakeFigDownloader();
    const results = await runExport(plan, (await figCtx(fake2)).ctx);
    for (const r of results) {
      expect(r.artifacts.fig).toBe("fresh");
    }
    expect(fake2.downloadCalls.length).toBe(0);
    // Even fresh-only runs close the downloader if it was instantiated... but it
    // never was here (no download needed), so close should be 0.
    expect(fake2.closeCalls).toBe(0);
    expect(fake2.ensureReadyCalls).toBe(0);
  });
});

describe("fig lane — disabled", () => {
  it("never constructs the downloader when fig is off", async () => {
    const fake = new FakeFigDownloader();
    let constructed = false;
    const plan = buildPlan(tree(2), "all", outRoot);
    const base = await figCtx(undefined, { fig: false });
    const ctx: ExportContext = {
      ...base.ctx,
      fig: async () => {
        constructed = true;
        return fake;
      },
    };
    const results = await runExport(plan, ctx);
    for (const r of results) {
      expect(r.artifacts.fig).toBeUndefined();
    }
    expect(constructed).toBe(false);
    expect(fake.downloadCalls.length).toBe(0);
  });
});

describe("fig lane — isolation from REST", () => {
  it("REST steps complete even when every downloadFig rejects", async () => {
    const fake = new FakeFigDownloader({
      defaultBehavior: { kind: "error", message: "boom" },
    });
    const plan = buildPlan(tree(2), "all", outRoot);
    const { ctx } = await figCtx(fake);
    const results = await runExport(plan, ctx);

    for (const r of results) {
      // REST artifacts done despite fig failure.
      expect(r.artifacts.meta).toBe("done");
      expect(r.artifacts.json).toBe("done");
      expect(r.artifacts.thumbnail).toBe("done");
      // fig failed.
      expect(r.artifacts.fig).toBe("failed");
      expect(r.errors.some((e) => e.step === "fig")).toBe(true);
    }

    // errors.log written with the fig failures.
    expect(await exists(path.join(outRoot, "errors.log"))).toBe(true);
    // One downloadFig call per file (the lane does not retry).
    expect(fake.downloadCallCounts[FILE_KEYS.components]).toBe(1);
    expect(fake.downloadCallCounts[FILE_KEYS.tokens]).toBe(1);
    expect(fake.closeCalls).toBe(1);
  });
});

describe("fig lane — FigAuthError fail-fast", () => {
  it("file 2 of 3 auth-fails → files 2+3 fig failed w/ guidance, file 1 done, REST unaffected, single warn", async () => {
    const fake = new FakeFigDownloader({
      behaviors: {
        [FILE_KEYS.components]: { kind: "ok" },
        [FILE_KEYS.tokens]: { kind: "auth" },
        // landing should never be attempted (lane stops).
        [FILE_KEYS.landing]: { kind: "ok" },
      },
    });
    const plan = buildPlan(tree(3), "all", outRoot);
    const { ctx, reporter } = await figCtx(fake);
    const results = await runExport(plan, ctx);

    const byKey = Object.fromEntries(results.map((r) => [r.key, r]));
    // File 1 fig done; files 2 + 3 failed.
    expect(byKey[FILE_KEYS.components]?.artifacts.fig).toBe("done");
    expect(byKey[FILE_KEYS.tokens]?.artifacts.fig).toBe("failed");
    expect(byKey[FILE_KEYS.landing]?.artifacts.fig).toBe("failed");

    // The login guidance is recorded as the error message for the failed files.
    for (const k of [FILE_KEYS.tokens, FILE_KEYS.landing]) {
      const figErr = byKey[k]?.errors.find((e) => e.step === "fig");
      expect(figErr?.message).toMatch(/login --browser/);
    }

    // REST unaffected for all three files.
    for (const r of results) {
      expect(r.artifacts.meta).toBe("done");
      expect(r.artifacts.json).toBe("done");
    }

    // landing's fig was never attempted (lane stopped after the auth failure).
    expect(fake.downloadCalls).toEqual([
      FILE_KEYS.components,
      FILE_KEYS.tokens,
    ]);

    // Exactly one warn about the login guidance.
    const loginWarns = reporter.warns.filter((w) => /login --browser/.test(w));
    expect(loginWarns.length).toBe(1);

    expect(fake.closeCalls).toBe(1);
  });
});

describe("fig lane — close on failure", () => {
  it("calls close() exactly once even when ensureReady auth-fails for all files", async () => {
    const fake = new FakeFigDownloader({
      ensureReadyError: new FigAuthError(),
    });
    const plan = buildPlan(tree(2), "all", outRoot);
    const { ctx } = await figCtx(fake);
    const results = await runExport(plan, ctx);

    // Every file's fig failed via the fail-fast path; REST still ran.
    for (const r of results) {
      expect(r.artifacts.fig).toBe("failed");
      expect(r.artifacts.meta).toBe("done");
    }
    // ensureReady was attempted once (first file), then the lane stopped.
    expect(fake.ensureReadyCalls).toBe(1);
    expect(fake.downloadCalls.length).toBe(0);
    expect(fake.closeCalls).toBe(1);
  });
});

describe("fig lane — cancellation", () => {
  it("rejects with CancelledError when the signal aborts before the run", async () => {
    const fake = new FakeFigDownloader();
    const plan = buildPlan(tree(2), "all", outRoot);
    const ac = new AbortController();
    const { ctx } = await figCtx(fake);
    const cancelledCtx: ExportContext = { ...ctx, signal: ac.signal };
    ac.abort();
    await expect(runExport(plan, cancelledCtx)).rejects.toMatchObject({
      name: "CancelledError",
    });
  });
});
