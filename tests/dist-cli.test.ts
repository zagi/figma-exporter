/**
 * Dist-level CLI e2e tests — bundler/ESM breakage canary.
 *
 * These tests ONLY run when `dist/cli.js` exists (i.e. AFTER `pnpm build`).
 * They spawn `node dist/cli.js` as a child process, pointing it at the
 * in-process mock server via FIGMA_API_BASE/FIGMA_TOKEN, to verify the BUILT
 * artifact behaves correctly end-to-end. A source-level import would pass even
 * if tsdown produced a broken bundle.
 *
 * Spawning pattern mirrors the SIGKILL e2e in fault-injection-e2e.test.ts.
 */

import { type SpawnOptions, spawn } from "node:child_process";
import type { Dirent } from "node:fs";
import { existsSync } from "node:fs";
import { access, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import {
  fileMetaFixture,
  NUMERIC_TEAM_URL,
  projectFilesFixtures,
} from "./mock-figma/fixtures.js";
import { type MockFigma, startMockFigma } from "./mock-figma/server.js";

// ---------------------------------------------------------------------------
// Gate: skip the entire suite when dist/cli.js is absent.
// ---------------------------------------------------------------------------

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_CLI = join(REPO_ROOT, "dist", "cli.js");

const DIST_CLI_EXISTS = existsSync(DIST_CLI);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface SpawnResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function spawnCli(
  args: string[],
  env: NodeJS.ProcessEnv = {},
  timeoutMs = 30_000,
): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const spawnOpts: SpawnOptions = {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
    };

    const child = spawn("node", [DIST_CLI, ...args], spawnOpts);

    const stdoutBufs: Buffer[] = [];
    const stderrBufs: Buffer[] = [];

    child.stdout?.on("data", (chunk: Buffer) => stdoutBufs.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrBufs.push(chunk));

    let timer: ReturnType<typeof setTimeout> | undefined;

    child.on("close", (code, signal) => {
      if (timer !== undefined) clearTimeout(timer);
      resolve({
        code,
        signal,
        stdout: Buffer.concat(stdoutBufs).toString("utf8"),
        stderr: Buffer.concat(stderrBufs).toString("utf8"),
      });
    });

    child.on("error", (err) => {
      if (timer !== undefined) clearTimeout(timer);
      reject(err);
    });

    timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`spawnCli timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function listFilesRecursive(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string, prefix: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(join(dir, e.name), rel);
      else out.push(rel);
    }
  }
  await walk(root, "");
  return out.sort();
}

// ---------------------------------------------------------------------------
// Mock server setup (shared across all dist tests).
// ---------------------------------------------------------------------------

let mock: MockFigma;
const savedThumbUrls: Array<{ restore: () => void }> = [];

beforeAll(async () => {
  if (!DIST_CLI_EXISTS) return; // server not needed when skipped

  mock = await startMockFigma();

  // Repoint fixture thumbnail URLs to the mock CDN (same pattern as export-e2e).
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
  if (!DIST_CLI_EXISTS) return;
  for (const s of savedThumbUrls) s.restore();
  await mock.close();
});

// Per-test temp dirs + env isolation.
let outDir: string;
let cfgDir: string;
let testEnv: NodeJS.ProcessEnv;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  if (!DIST_CLI_EXISTS) return;
  outDir = await mkdtemp(join(tmpdir(), "fe-dist-out-"));
  cfgDir = await mkdtemp(join(tmpdir(), "fe-dist-cfg-"));
  testEnv = {
    XDG_CONFIG_HOME: cfgDir,
    FIGMA_TOKEN: "dist-test-token-1234567890",
    FIGMA_API_BASE: mock.baseUrl,
    // Suppress interactive prompts / colour / spinners in captured output.
    NO_COLOR: "1",
    TERM: "dumb",
  };
  savedEnv.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME;
  savedEnv.FIGMA_TOKEN = process.env.FIGMA_TOKEN;
  savedEnv.FIGMA_API_BASE = process.env.FIGMA_API_BASE;
  mock.faults.reset();
});

afterEach(async () => {
  if (!DIST_CLI_EXISTS) return;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  mock.faults.reset();
  if (outDir) await rm(outDir, { recursive: true, force: true });
  if (cfgDir) await rm(cfgDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Tests — all wrapped in describe.skipIf so the suite file loads cleanly when
// dist is absent, without any top-level side-effects.
// ---------------------------------------------------------------------------

const DIST_TIMEOUT = 45_000; // generous; build CI can be slow

describe.skipIf(!DIST_CLI_EXISTS)(
  "dist-cli: built artifact smoke tests",
  () => {
    // -------------------------------------------------------------------------
    // 1. --help → exit 0, contains all flag names and Examples section
    // -------------------------------------------------------------------------
    it(
      "--help → exit 0, contains flag names and Examples section",
      async () => {
        const result = await spawnCli(["--help"], testEnv);

        expect(result.code).toBe(0);

        // The combined output (stdout or stderr — commander can use either)
        const out = result.stdout + result.stderr;

        // Every defined flag name must appear in help output.
        expect(out).toContain("--fig");
        expect(out).toContain("--zip");
        expect(out).toContain("--rpm");
        expect(out).toContain("--pdf-merge-cap");
        expect(out).toContain("--yes");
        expect(out).toContain("--team");
        expect(out).toContain("--out");
        expect(out).toContain("--no-pdf");
        expect(out).toContain("--no-assets");
        expect(out).toContain("--concurrency");
        expect(out).toContain("--force");
        expect(out).toContain("--headed");
        expect(out).toContain("--fig-timeout");

        // Examples section must be present.
        expect(out).toContain("Examples:");
      },
      DIST_TIMEOUT,
    );

    // -------------------------------------------------------------------------
    // 2. --version → exit 0, output is a semver string
    // -------------------------------------------------------------------------
    it(
      "--version → exit 0, semver output",
      async () => {
        const result = await spawnCli(["--version"], testEnv);

        expect(result.code).toBe(0);

        const out = (result.stdout + result.stderr).trim();
        // Loose semver check: contains at least one dot-separated number group.
        expect(out).toMatch(/\d+\.\d+/);
      },
      DIST_TIMEOUT,
    );

    // -------------------------------------------------------------------------
    // 3. --nope → exit 2 (unknown option / usage error)
    // -------------------------------------------------------------------------
    it(
      "--nope → exit 2 (unknown option)",
      async () => {
        const result = await spawnCli(["--nope"], testEnv);
        expect(result.code).toBe(2);
      },
      DIST_TIMEOUT,
    );

    // -------------------------------------------------------------------------
    // 4. `login` with no token, non-TTY → exit 3 (auth error)
    // -------------------------------------------------------------------------
    it(
      "login with no token in non-TTY context → exit 3",
      async () => {
        // Pass an env without FIGMA_TOKEN so the auth resolution fails.
        const envNoToken: NodeJS.ProcessEnv = {
          ...testEnv,
          FIGMA_TOKEN: undefined, // omit
        };
        // Delete it explicitly to ensure the child doesn't inherit it.
        const { FIGMA_TOKEN: _removed, ...cleanEnv } = envNoToken;
        const result = await spawnCli(["login"], cleanEnv);
        // Non-TTY + no token → AuthError → exit 3.
        expect(result.code).toBe(3);
      },
      DIST_TIMEOUT,
    );

    // -------------------------------------------------------------------------
    // 5. Full happy-path run — the bundler breakage canary.
    //    --yes --team <mock> --out <tmp> --no-pdf --no-assets --rpm 30 (no --fig, default off)
    //    → exit 0; expected artifact tree on disk; manifest present.
    // -------------------------------------------------------------------------
    it(
      "happy-path export: exit 0, meta.json/document.json/thumbnail.png per file, manifest.json present",
      async () => {
        const result = await spawnCli(
          [
            "--yes",
            "--team",
            NUMERIC_TEAM_URL,
            "--out",
            outDir,
            "--rpm",
            "30",
            // no --fig (default: disabled)
            "--no-pdf",
            "--no-assets",
          ],
          testEnv,
          DIST_TIMEOUT,
        );

        // The primary bundler breakage canary: a broken ESM/CJS bundle would
        // surface as an import error or runtime crash here.
        expect(result.code).toBe(0);

        const files = await listFilesRecursive(outDir);

        // Each of the 3 fixture files must produce its three core artifacts.
        expect(files.filter((f) => f.endsWith("/meta.json")).length).toBe(3);
        expect(files.filter((f) => f.endsWith("/document.json")).length).toBe(
          3,
        );
        expect(files.filter((f) => f.endsWith("/thumbnail.png")).length).toBe(
          3,
        );

        // Top-level manifest must be present and parse as valid JSON.
        expect(files).toContain("manifest.json");
        const manifest = JSON.parse(
          await readFile(join(outDir, "manifest.json"), "utf8"),
        ) as { files: Record<string, unknown> };
        expect(Object.keys(manifest.files).length).toBe(3);

        // No error log on a clean run.
        expect(files).not.toContain("errors.log");
      },
      DIST_TIMEOUT,
    );

    // -------------------------------------------------------------------------
    // 6. Rerun (resume path) — same outDir, all files fresh → exit 0.
    //    Verifies the manifest-based skip path works correctly through the bundle.
    // -------------------------------------------------------------------------
    it(
      "rerun after happy-path: exit 0 (resume path works from dist)",
      async () => {
        // First run to populate the output directory.
        const first = await spawnCli(
          [
            "--yes",
            "--team",
            NUMERIC_TEAM_URL,
            "--out",
            outDir,
            "--rpm",
            "30",
            // no --fig (default: disabled)
            "--no-pdf",
            "--no-assets",
          ],
          testEnv,
          DIST_TIMEOUT,
        );
        expect(first.code).toBe(0);

        // Second run against the SAME outDir — all files fresh, should skip & exit 0.
        const second = await spawnCli(
          [
            "--yes",
            "--team",
            NUMERIC_TEAM_URL,
            "--out",
            outDir,
            "--rpm",
            "30",
            // no --fig (default: disabled)
            "--no-pdf",
            "--no-assets",
          ],
          testEnv,
          DIST_TIMEOUT,
        );
        expect(second.code).toBe(0);

        // Manifest must still be intact.
        expect(await pathExists(join(outDir, "manifest.json"))).toBe(true);
      },
      // Two runs back-to-back — give ample time.
      DIST_TIMEOUT * 2,
    );
  },
);
