/**
 * Fault-injection end-to-end tests that need a CHILD process (so we can SIGKILL
 * it mid-run) plus the in-process mock Figma server.
 *
 * SIGKILL-resume: spawn the real CLI (`tsx src/cli.ts --yes …`) pointed at the
 * mock via FIGMA_API_BASE/FIGMA_TOKEN. A deterministic `cdnStallAfter` fault
 * parks the FIRST file's thumbnail download forever, so a `.part-<pid>-<rand>`
 * temp file is guaranteed on disk while a download is in flight. We poll for that
 * temp file, SIGKILL the child (no graceful teardown), then RERUN in-process and
 * assert: the rerun completes (exit 0), the sweep removed every `.part-*`
 * residue, and the manifest is consistent (all three files recorded). The stall
 * fault is one-shot — consumed by the killed child — so the rerun's thumbnail
 * download succeeds normally.
 *
 * 429-injection (pipeline level): a single 429 on the `file` route during a full
 * in-process run must NOT fail the run (the API client's retry absorbs it) —
 * exit 0. The exhaustive client-level 429/backoff behaviour is covered in
 * api-retry.test.ts; this is just the end-to-end "a transient 429 is invisible".
 */

import { spawn } from "node:child_process";
import type { Dirent } from "node:fs";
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
import { runCli } from "../src/cli.js";
import {
  FILE_KEYS,
  fileMetaFixture,
  NUMERIC_TEAM_URL,
  projectFilesFixtures,
} from "./mock-figma/fixtures.js";
import { type MockFigma, startMockFigma } from "./mock-figma/server.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TSX_BIN = join(REPO_ROOT, "node_modules", ".bin", "tsx");
const CLI_ENTRY = join(REPO_ROOT, "src", "cli.ts");

let mock: MockFigma;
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

beforeAll(async () => {
  mock = await startMockFigma();
  // Repoint every fixture thumbnail at the mock CDN (keyed by file key) so the
  // thumbnail step downloads from a route we can fault deterministically.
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

let outDir: string;
let cfgDir: string;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  outDir = await mkdtemp(join(tmpdir(), "fe-fault-out-"));
  cfgDir = await mkdtemp(join(tmpdir(), "fe-fault-cfg-"));
  savedEnv.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME;
  savedEnv.FIGMA_TOKEN = process.env.FIGMA_TOKEN;
  savedEnv.FIGMA_API_BASE = process.env.FIGMA_API_BASE;
  process.env.XDG_CONFIG_HOME = cfgDir;
  process.env.FIGMA_TOKEN = "fault-token-1234567890";
  process.env.FIGMA_API_BASE = mock.baseUrl;
  mock.faults.reset();
});

afterEach(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  // Tear down any parked stall sockets before the next test.
  mock.faults.reset();
  await rm(outDir, { recursive: true, force: true });
  await rm(cfgDir, { recursive: true, force: true });
});

const FAULT_TIMEOUT = 60_000;

/** Find any leftover `.part-<pid>-<rand>` file under a directory. */
async function findPartFile(root: string): Promise<string | undefined> {
  const all = await listFiles(root);
  return all.find((f) => /\.part-\d+-[0-9a-f]+$/.test(f));
}

describe("fault e2e — SIGKILL mid-download then resume", () => {
  it(
    "a killed run leaves a .part file; the rerun sweeps it and completes (exit 0)",
    async () => {
      // Park the FIRST file's thumbnail download forever (write 1 byte, then
      // stall): guarantees a `.part-` temp file appears while the download is in
      // flight. One-shot — consumed by this child; the rerun won't see it.
      mock.faults.cdnStallAfter(FILE_KEYS.components, 1);

      // Spawn the real CLI as a child. Serial + no pdf/assets so the very first
      // file's thumbnail is the in-flight work when we kill it.
      const child = spawn(
        TSX_BIN,
        [
          CLI_ENTRY,
          "--yes",
          "--team",
          NUMERIC_TEAM_URL,
          "--out",
          outDir,
          "--rpm",
          "30",
          "--concurrency",
          "1",
          "--no-pdf",
          "--no-assets",
        ],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            XDG_CONFIG_HOME: cfgDir,
            FIGMA_TOKEN: "fault-token-1234567890",
            FIGMA_API_BASE: mock.baseUrl,
          },
          stdio: "ignore",
        },
      );

      // The child should exit only because we kill it; if it dies on its own,
      // surface that so the test fails loudly rather than hanging.
      let exitedEarly = false;
      child.on("exit", () => {
        exitedEarly = true;
      });

      try {
        // Poll until the stalled thumbnail download has created a `.part-` file.
        const start = Date.now();
        let part: string | undefined;
        while (part === undefined) {
          if (exitedEarly) {
            throw new Error("child exited before a .part file appeared");
          }
          if (Date.now() - start > 30_000) {
            throw new Error("timed out waiting for a .part file");
          }
          await new Promise((r) => setTimeout(r, 50));
          part = await findPartFile(outDir);
        }
        // A download is genuinely in flight: a .part temp exists on disk.
        expect(part).toBeDefined();

        // Hard-kill the child (SIGKILL → no graceful teardown, no sweep).
        child.kill("SIGKILL");
        await new Promise<void>((resolve) => {
          if (exitedEarly) return resolve();
          child.on("exit", () => resolve());
        });
      } finally {
        if (!child.killed) child.kill("SIGKILL");
      }

      // The killed child left at least the .part residue behind.
      expect(await findPartFile(outDir)).toBeDefined();

      // Clear the (already-consumed) fault + tear down the parked socket so the
      // rerun's thumbnail download succeeds promptly.
      mock.faults.reset();

      // RERUN in-process against the SAME output root → must complete, sweep the
      // .part residue, and record all three files.
      const code = await runCli([
        "--yes",
        "--team",
        NUMERIC_TEAM_URL,
        "--out",
        outDir,
        "--rpm",
        "30",
        "--no-pdf",
        "--no-assets",
      ]);
      expect(code).toBe(0);

      // No .part-* residue remains anywhere under the output root.
      expect(await findPartFile(outDir)).toBeUndefined();

      // The manifest is consistent: all three files recorded.
      expect(await pathExists(join(outDir, "manifest.json"))).toBe(true);
      const manifest = JSON.parse(
        await readFile(join(outDir, "manifest.json"), "utf8"),
      ) as { files: Record<string, unknown> };
      expect(Object.keys(manifest.files).length).toBe(3);

      // Every file ended up with its three artifacts on disk.
      const files = await listFiles(outDir);
      expect(files.filter((f) => f.endsWith("/meta.json")).length).toBe(3);
      expect(files.filter((f) => f.endsWith("/document.json")).length).toBe(3);
      expect(files.filter((f) => f.endsWith("/thumbnail.png")).length).toBe(3);
    },
    FAULT_TIMEOUT,
  );
});

describe("fault e2e — transient 429 at pipeline level", () => {
  it(
    "a single 429 on the file route is absorbed by retry; the run still exits 0",
    async () => {
      // One 429 (Retry-After: 1s) on the next `file` (document) request. The API
      // client's retry path waits and retries, so no json step fails.
      mock.faults.once429("file", 1);

      const code = await runCli([
        "--yes",
        "--team",
        NUMERIC_TEAM_URL,
        "--out",
        outDir,
        "--rpm",
        "30",
        "--no-pdf",
        "--no-assets",
      ]);
      expect(code).toBe(0);
      // No failures → no errors.log.
      expect(await pathExists(join(outDir, "errors.log"))).toBe(false);
    },
    FAULT_TIMEOUT,
  );
});
