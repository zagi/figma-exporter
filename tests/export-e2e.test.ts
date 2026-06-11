/**
 * End-to-end tests for the default export command, driven entirely through
 * `runCli(["--yes", …])` (no TTY needed). They exercise the real wiring:
 * resolveRunOptions → token → limiter/API → discovery → plan → manifest →
 * runExport → exit code, against the in-process mock Figma server.
 *
 * To stay hermetic and fast, the fixtures' thumbnail URLs are repointed at the
 * mock CDN for the duration of these tests: the listing URL downloads succeed on
 * the first try, so no rate-limited render-fallback calls are made (keeping the
 * run well within the burst budget even at the CLI's clamped rpm).
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  access,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { runCli } from "../src/cli.js";
import {
  fileMetaFixture,
  NUMERIC_TEAM_URL,
  projectFilesFixtures,
} from "../tests/mock-figma/fixtures.js";
import { type MockFigma, startMockFigma } from "../tests/mock-figma/server.js";

let mock: MockFigma;
/** Saved fixture thumbnail URLs, restored in afterAll. */
const savedThumbUrls: Array<{ restore: () => void }> = [];

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** Recursively collect file paths (relative to root) under a directory. */
async function listFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(join(dir, e.name), rel);
      else out.push(rel);
    }
  }
  await walk(root, "");
  return out.sort();
}

/** Is /usr/bin/unzip available (macOS always; some CI images may lack it)? */
function hasUnzip(): boolean {
  try {
    execFileSync("/usr/bin/unzip", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
const UNZIP = hasUnzip();

/** List archive entry names (files only) via `unzip -l`, sorted. */
function listZip(zipPath: string): string[] {
  const out = execFileSync("/usr/bin/unzip", ["-l", zipPath], {
    encoding: "utf8",
  });
  const names: string[] = [];
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*\d+\s+\d{2}-\d{2}-\d{4}\s+\d{2}:\d{2}\s+(.+)$/);
    if (m?.[1] && !m[1].endsWith("/")) names.push(m[1]);
  }
  return names.sort();
}

beforeAll(async () => {
  mock = await startMockFigma();

  // Repoint every fixture thumbnail URL at the mock CDN so the thumbnail step
  // succeeds on the listing URL (no external network, no render fallback).
  for (const proj of Object.values(projectFilesFixtures)) {
    for (const file of proj.files) {
      const original = file.thumbnail_url;
      file.thumbnail_url = mock.cdnThumbUrl(file.key);
      savedThumbUrls.push({
        restore: () => {
          if (original === undefined) delete file.thumbnail_url;
          else file.thumbnail_url = original;
        },
      });
    }
  }
  const metaOriginal = fileMetaFixture.file.thumbnail_url;
  fileMetaFixture.file.thumbnail_url = mock.cdnThumbUrl("meta");
  savedThumbUrls.push({
    restore: () => {
      fileMetaFixture.file.thumbnail_url = metaOriginal;
    },
  });
});

afterAll(async () => {
  for (const s of savedThumbUrls) s.restore();
  await mock.close();
});

// Each test gets a fresh output dir + isolated config dir + token/base env.
let outDir: string;
let cfgDir: string;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  outDir = await mkdtemp(join(tmpdir(), "fe-e2e-out-"));
  cfgDir = await mkdtemp(join(tmpdir(), "fe-e2e-cfg-"));
  savedEnv.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME;
  savedEnv.FIGMA_TOKEN = process.env.FIGMA_TOKEN;
  savedEnv.FIGMA_API_BASE = process.env.FIGMA_API_BASE;
  process.env.XDG_CONFIG_HOME = cfgDir;
  process.env.FIGMA_TOKEN = "e2e-token-1234567890";
  process.env.FIGMA_API_BASE = mock.baseUrl;
  mock.faults.reset();
});

afterEach(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(outDir, { recursive: true, force: true });
  // The --zip tests write a sibling `<out>.zip` outside outDir — clean it too.
  await rm(`${outDir}.zip`, { force: true });
  await rm(cfgDir, { recursive: true, force: true });
});

// These run real rate-limited requests against the mock at the CLI's clamped
// rpm (≤30), so a full team export takes several seconds — give them headroom.
const E2E_TIMEOUT = 30_000;

/** The flags every test shares; `outDir` varies per test. */
function exportArgs(): string[] {
  return ["--yes", "--team", NUMERIC_TEAM_URL, "--out", outDir, "--rpm", "30"];
}

describe("export e2e (non-interactive --yes)", () => {
  it(
    "exports the full tree to disk and exits 0; a rerun is all-fresh (exit 0)",
    async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const code = await runCli(exportArgs());
        expect(code).toBe(0);

        const files = await listFiles(outDir);
        // Three files under Design Systems (Core Library: Components, Tokens;
        // Marketing Site: Landing), each with meta/document/thumbnail + manifest.
        expect(files).toContain("manifest.json");
        expect(files.filter((f) => f.endsWith("/meta.json")).length).toBe(3);
        expect(files.filter((f) => f.endsWith("/document.json")).length).toBe(
          3,
        );
        expect(files.filter((f) => f.endsWith("/thumbnail.png")).length).toBe(
          3,
        );
        // No failures → no errors.log.
        expect(files).not.toContain("errors.log");

        // The manifest records all three files.
        const manifest = JSON.parse(
          await readFile(join(outDir, "manifest.json"), "utf8"),
        ) as { files: Record<string, unknown> };
        expect(Object.keys(manifest.files).length).toBe(3);

        // Clear recorded calls so we can isolate the second run's output.
        logSpy.mockClear();

        // Rerun: everything is fresh → still exit 0, errors.log still absent.
        const code2 = await runCli(exportArgs());
        expect(code2).toBe(0);
        expect(await pathExists(join(outDir, "errors.log"))).toBe(false);

        // The resume notice must fire: "N of N unchanged — skipping (use --force)"
        // where N equals the plan length (3 files, all fresh).
        const loggedLines = logSpy.mock.calls.map((args) => String(args[0]));
        const noticeLine = loggedLines.find((l) =>
          /\d+ of \d+ unchanged/.test(l),
        );
        expect(noticeLine).toBeDefined();
        // All 3 files should be reported as unchanged.
        const match = noticeLine?.match(/^(\d+) of (\d+) unchanged/);
        expect(match).not.toBeNull();
        expect(Number(match?.[1])).toBe(3); // n unchanged
        expect(Number(match?.[2])).toBe(3); // N total
      } finally {
        logSpy.mockRestore();
      }
    },
    E2E_TIMEOUT,
  );

  it(
    "unknown team → exit 2 AND stderr contains per-team reason",
    async () => {
      const stderrLines: string[] = [];
      const stderrWrite = vi
        .spyOn(process.stderr, "write")
        .mockImplementation((chunk) => {
          stderrLines.push(
            typeof chunk === "string" ? chunk : chunk.toString(),
          );
          return true;
        });
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        // Use a team id that the mock server does not know (returns 404).
        const code = await runCli([
          "--yes",
          "--team",
          "999999999",
          "--out",
          outDir,
          "--rpm",
          "30",
        ]);
        expect(code).toBe(2);
        // stderr must contain a line that mentions the bad team id.
        const combined = stderrLines.join("\n");
        expect(combined).toMatch(/999999999/);
        // F24: the command-level DiscoveryError surfaces its per-team warnings to
        // stderr with the `discovery:` prefix (the cli.ts DiscoveryError handler).
        expect(combined).toMatch(/discovery:/);
      } finally {
        stderrWrite.mockRestore();
        logSpy.mockRestore();
      }
    },
    E2E_TIMEOUT,
  );

  it(
    "a failing file yields exit 1 and writes errors.log",
    async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        // Truncate the document body on every `file`-route request. The json step
        // retries with a fresh Response 3× per file (no API-client backoff — body
        // failures don't trip the retry/backoff path) and then fails. With a
        // generous cap, ALL files' json steps fail deterministically; meta and
        // thumbnail are isolated and still succeed. Failures → exit 1.
        // Pass --no-assets so the asset downloads don't add to the runtime of
        // this test (which already exhausts the client retry budget for json).
        mock.faults.cutMidBodyTimes("file", 100);

        const code = await runCli([...exportArgs(), "--no-assets"]);
        expect(code).toBe(1);

        // errors.log exists and records the failing step (json).
        const errLog = join(outDir, "errors.log");
        expect(await pathExists(errLog)).toBe(true);
        const contents = await readFile(errLog, "utf8");
        expect(contents.trim().length).toBeGreaterThan(0);
        expect(contents).toMatch(/\bjson\b/);
      } finally {
        logSpy.mockRestore();
      }
    },
    E2E_TIMEOUT,
  );
});

describe("export e2e — freshness-aware estimate on rerun", () => {
  it(
    "estimate on second run reflects ~0 remaining files (small API-call count)",
    async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        // First run — exports everything.
        const code1 = await runCli([
          ...exportArgs(),
          "--no-pdf",
          "--no-assets",
        ]);
        expect(code1).toBe(0);

        logSpy.mockClear();

        // Second run — everything is fresh; estimate must reflect 0 remaining.
        const code2 = await runCli([
          ...exportArgs(),
          "--no-pdf",
          "--no-assets",
        ]);
        expect(code2).toBe(0);

        const loggedLines = logSpy.mock.calls.map((args) => String(args[0]));
        // Find the estimate line (contains "API call" or "0 API calls").
        const estimateLine = loggedLines.find((l) => /API call/.test(l));
        expect(estimateLine).toBeDefined();

        // The estimate must report 0 API calls (all files fresh → 0 remaining).
        const callCountMatch = estimateLine?.match(/^~(\d+) API call/);
        expect(callCountMatch).not.toBeNull();
        expect(Number(callCountMatch?.[1])).toBe(0);
      } finally {
        logSpy.mockRestore();
      }
    },
    E2E_TIMEOUT,
  );
});

// Two-run error-log tests need extra headroom: the fault run exhausts the
// client retry budget per file (~7s × 3 files concurrent), then the force-
// rerun re-exports everything. Give them 2× the single-run budget.
const E2E_TWO_RUN_TIMEOUT = E2E_TIMEOUT * 2;

describe("export e2e — per-run errors.log", () => {
  it(
    "errors.log cleared on a succeeding rerun after a prior failure",
    async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        // Run 1: inject faults so json downloads fail → exit 1 + errors.log written.
        mock.faults.cutMidBodyTimes("file", 100);
        const code1 = await runCli([...exportArgs(), "--no-assets"]);
        expect(code1).toBe(1);

        const errLog = join(outDir, "errors.log");
        expect(await pathExists(errLog)).toBe(true);
        const contents1 = await readFile(errLog, "utf8");
        expect(contents1.trim().length).toBeGreaterThan(0);

        // Run 2: clear faults (all steps succeed) + --force to re-export.
        // errors.log must be ABSENT after a clean run.
        mock.faults.reset();
        const code2 = await runCli([...exportArgs(), "--no-assets", "--force"]);
        expect(code2).toBe(0);

        // errors.log must be gone — a clean run produces no file.
        expect(await pathExists(errLog)).toBe(false);
      } finally {
        logSpy.mockRestore();
      }
    },
    E2E_TWO_RUN_TIMEOUT,
  );

  it.skipIf(!UNZIP)(
    "rerun success → errors.log absent from the zip listing",
    async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        // Run 1: inject faults → errors.log written + zipped.
        mock.faults.cutMidBodyTimes("file", 100);
        const code1 = await runCli([...exportArgs(), "--no-assets", "--zip"]);
        expect(code1).toBe(1);

        const destZip = `${outDir}.zip`;
        expect(await pathExists(destZip)).toBe(true);
        const names1 = listZip(destZip);
        expect(names1).toContain("errors.log");

        // Run 2: fix faults → clean run, errors.log removed from disk.
        mock.faults.reset();
        const code2 = await runCli([
          ...exportArgs(),
          "--no-assets",
          "--zip",
          "--force",
        ]);
        expect(code2).toBe(0);

        // errors.log must be absent from the zip on the second run.
        const names2 = listZip(destZip);
        expect(names2).not.toContain("errors.log");
      } finally {
        logSpy.mockRestore();
      }
    },
    E2E_TWO_RUN_TIMEOUT,
  );
});

describe.skipIf(!UNZIP)("export e2e — --zip", () => {
  it(
    "writes a sibling <out>.zip containing only the manifest allowlist; planted files are excluded",
    async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        // Keep it fast + deterministic: meta/thumbnail/json only (no pdf/assets
        // render traffic). The full allowlist-from-manifest path is still tested.
        const code = await runCli([
          ...exportArgs(),
          "--no-pdf",
          "--no-assets",
          "--zip",
        ]);
        expect(code).toBe(0);

        const destZip = `${outDir}.zip`;
        expect(await pathExists(destZip)).toBe(true);

        // The export produced 3 files, each with meta/thumbnail/document, plus a
        // run-level manifest.json. No failures → no errors.log. Plant an external
        // file and a leftover .part file in the OUTPUT ROOT after the run but
        // before a SECOND zip, and assert they never enter the archive.
        const onDisk = await listFiles(outDir);
        const expectedEntries = onDisk.filter(
          (f) =>
            f === "manifest.json" ||
            f.endsWith("/meta.json") ||
            f.endsWith("/thumbnail.png") ||
            f.endsWith("/document.json"),
        );

        const names = listZip(destZip);
        expect(names).toEqual(expectedEntries.sort());
        // Sanity: exactly the 9 artifacts + manifest = 10 entries.
        expect(names.length).toBe(10);

        // Plant operational/external files, then re-zip via a second --zip run
        // (a rerun is all-fresh, fast) and confirm the plants are NOT archived.
        await writeFile(join(outDir, "secret.txt"), "do not ship");
        await writeFile(
          join(outDir, "document.json.part-999-deadbeef"),
          "leftover",
        );

        logSpy.mockClear();
        const code2 = await runCli([
          ...exportArgs(),
          "--no-pdf",
          "--no-assets",
          "--zip",
        ]);
        expect(code2).toBe(0);

        const names2 = listZip(destZip);
        expect(names2).not.toContain("secret.txt");
        expect(names2.some((n) => n.includes(".part-"))).toBe(false);
        // The allowlist set is unchanged by the plants.
        expect(names2).toEqual(expectedEntries.sort());
      } finally {
        logSpy.mockRestore();
      }
    },
    E2E_TIMEOUT,
  );

  it(
    "zip still written on failure runs; errors.log included in archive if unzip available",
    async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        // Truncate the document body on file requests to make json download fail.
        // Use --no-assets to keep the test fast (same pattern as the failing-file test).
        mock.faults.cutMidBodyTimes("file", 100);

        const code = await runCli([
          ...exportArgs(),
          "--no-pdf",
          "--no-assets",
          "--zip",
        ]);
        expect(code).toBe(1);

        // errors.log exists on disk.
        const errLog = join(outDir, "errors.log");
        expect(await pathExists(errLog)).toBe(true);

        // Zip file is written despite the failures.
        const destZip = `${outDir}.zip`;
        expect(await pathExists(destZip)).toBe(true);

        // If unzip is available, verify errors.log is among the zip entries.
        const names = listZip(destZip);
        expect(names).toContain("errors.log");
      } finally {
        logSpy.mockRestore();
      }
    },
    E2E_TIMEOUT,
  );

  it(
    "REGRESSION: --out with a RELATIVE path — zip contains document.json entries (not near-empty)",
    async () => {
      // Before the fix, resolveRunOptions did NOT resolve --out to absolute.
      // buildPlan stored entry.dir as a RELATIVE path. buildAllowlist's
      // path.isAbsolute(entry.dir) was false → path.join(outRoot, entry.dir)
      // double-prefixed to e.g. "<out>/<out>/Team/…" → artifacts missing on
      // disk → zip contained ONLY manifest.json while exiting 0.
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      // Use a unique relative dir name under cwd so runs don't clash.
      const relSuffix = randomBytes(4).toString("hex");
      const relOut = `./figex-rel-${relSuffix}`;
      const absOut = join(process.cwd(), `figex-rel-${relSuffix}`);
      try {
        const code = await runCli([
          "--yes",
          "--team",
          NUMERIC_TEAM_URL,
          "--out",
          relOut, // <-- relative path; the regression the reviewer demanded
          "--rpm",
          "30",
          "--no-pdf",
          "--no-assets",
          "--zip",
        ]);
        expect(code).toBe(0);

        const destZip = `${absOut}.zip`;
        expect(await pathExists(destZip)).toBe(true);

        // The zip MUST contain document.json entries. Before the fix it
        // contained ONLY manifest.json (the double-prefix bug).
        const names = listZip(destZip);
        expect(names.filter((n) => n.endsWith("/document.json")).length).toBe(
          3,
        );
        expect(names).toContain("manifest.json");
        // 3 files × (meta + thumbnail + document) + manifest = 10 entries.
        expect(names.length).toBe(10);
      } finally {
        logSpy.mockRestore();
        await rm(absOut, { recursive: true, force: true });
        await rm(`${absOut}.zip`, { force: true });
      }
    },
    E2E_TIMEOUT,
  );
});
