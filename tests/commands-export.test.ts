/**
 * Matrix tests for the PURE resolveRunOptions in src/commands/export.ts:
 * flag parsing, integer clamps, invalid-ref handling (CliError 2 with hint),
 * --yes ref requirement, --team precedence over config (no merge), and the
 * artifact-flag → ResolvedOptions mapping.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSigintHandler,
  makeFigFactory,
  type RawFlags,
  resolveRunOptions,
  runExportAction,
} from "../src/commands/export.js";
import type { Config } from "../src/config/config.js";
import * as configModule from "../src/config/config.js";
import * as tokenModule from "../src/config/token.js";
import * as discoveryModule from "../src/core/discover.js";
import * as manifestModule from "../src/core/manifest.js";
import * as pipelineModule from "../src/core/pipeline.js";
import { FigAuthError } from "../src/fig/downloader.js";
import * as progressModule from "../src/ui/progress.js";
import { CliError } from "../src/util/errors.js";
import { defaultOptions, RecordingReporter } from "./helpers/export-context.js";

const EMPTY_CONFIG: Config = { version: 1 };
const CONFIG_WITH_TEAMS: Config = {
  version: 1,
  teams: [
    { id: "111111111", name: "Saved A" },
    { id: "222222222", name: "Saved B" },
  ],
};

const TEAM_URL = "https://www.figma.com/files/team/333333333/Flag-Team";
const FILE_URL = "https://www.figma.com/design/ABCdef1234567890/My-File";

/** Resolve against an empty env unless a test overrides it. */
function run(flags: RawFlags, config: Config = EMPTY_CONFIG) {
  return resolveRunOptions(flags, config, {} as NodeJS.ProcessEnv);
}

describe("resolveRunOptions — refs & precedence", () => {
  it("parses a --team URL to its numeric id", () => {
    const r = run({ team: [TEAM_URL] });
    expect(r.teamRefs).toEqual(["333333333"]);
    expect(r.fileRefs).toEqual([]);
  });

  it("accepts a raw numeric team id and a raw file key", () => {
    const r = run({ team: ["444444444"], file: ["ZyXwVu9876543210"] });
    expect(r.teamRefs).toEqual(["444444444"]);
    expect(r.fileRefs).toEqual(["ZyXwVu9876543210"]);
  });

  it("parses a --file URL to its key", () => {
    const r = run({ file: [FILE_URL] });
    expect(r.fileRefs).toEqual(["ABCdef1234567890"]);
  });

  it("--team flags OVERRIDE config teams (not merged)", () => {
    const r = run({ team: [TEAM_URL] }, CONFIG_WITH_TEAMS);
    expect(r.teamRefs).toEqual(["333333333"]);
  });

  it("falls back to config teams when no --team flag is given", () => {
    const r = run({}, CONFIG_WITH_TEAMS);
    expect(r.teamRefs).toEqual(["111111111", "222222222"]);
  });

  it("no team flag and no config teams → empty teamRefs (interactive will onboard)", () => {
    const r = run({});
    expect(r.teamRefs).toEqual([]);
    expect(r.fileRefs).toEqual([]);
  });
});

describe("resolveRunOptions — invalid refs", () => {
  it("invalid team ref → CliError 2 naming the bad ref + format hint", () => {
    try {
      run({ team: ["not-a-team"] });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(2);
      expect((err as CliError).message).toContain("not-a-team");
      expect((err as CliError).message).toMatch(/figma\.com/);
    }
  });

  it("lists every bad team ref in one error", () => {
    try {
      run({ team: ["bad1", "444444444", "bad2"] });
      expect.unreachable("should have thrown");
    } catch (err) {
      const msg = (err as CliError).message;
      expect(msg).toContain("bad1");
      expect(msg).toContain("bad2");
    }
  });

  it("invalid file ref → CliError 2", () => {
    try {
      run({ file: ["too-short"] });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect((err as CliError).exitCode).toBe(2);
      expect((err as CliError).message).toContain("too-short");
    }
  });
});

describe("resolveRunOptions — --yes", () => {
  it("--yes with no refs and no config → CliError 2 with guidance", () => {
    try {
      run({ yes: true });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect((err as CliError).exitCode).toBe(2);
      expect((err as CliError).message).toContain("no teams configured");
    }
  });

  it("--yes with config teams is OK and selects all", () => {
    const r = run({ yes: true }, CONFIG_WITH_TEAMS);
    expect(r.teamRefs).toEqual(["111111111", "222222222"]);
    expect(r.selection).toBe("all");
    expect(r.yes).toBe(true);
  });

  it("--yes with a --team flag is OK", () => {
    const r = run({ yes: true, team: [TEAM_URL] });
    expect(r.teamRefs).toEqual(["333333333"]);
    expect(r.selection).toBe("all");
  });

  it("--yes with only a --file ref is OK", () => {
    const r = run({ yes: true, file: [FILE_URL] });
    expect(r.fileRefs).toEqual(["ABCdef1234567890"]);
    expect(r.selection).toBe("all");
  });

  it("--all without --yes also selects all", () => {
    const r = run({ all: true, team: [TEAM_URL] });
    expect(r.selection).toBe("all");
    expect(r.yes).toBe(false);
  });

  it("interactive (no --all/--yes) leaves selection undefined", () => {
    const r = run({ team: [TEAM_URL] });
    expect(r.selection).toBeUndefined();
  });
});

describe("resolveRunOptions — concurrency & rpm clamps", () => {
  it("defaults concurrency=2, rpm=10", () => {
    const r = run({ team: [TEAM_URL] });
    expect(r.opts.concurrency).toBe(2);
    expect(r.opts.rpm).toBe(10);
  });

  it.each([
    ["0 → clamp to 1", "0", 1],
    ["1 → 1", "1", 1],
    ["8 → 8", "8", 8],
    ["99 → clamp to 8", "99", 8],
  ])("concurrency %s", (_desc, raw, expected) => {
    expect(run({ team: [TEAM_URL], concurrency: raw }).opts.concurrency).toBe(
      expected,
    );
  });

  it.each([
    ["1 → clamp to 5", "1", 5],
    ["5 → 5", "5", 5],
    ["30 → 30", "30", 30],
    ["1000 → clamp to 30", "1000", 30],
  ])("rpm %s", (_desc, raw, expected) => {
    expect(run({ team: [TEAM_URL], rpm: raw }).opts.rpm).toBe(expected);
  });

  it("non-numeric concurrency → CliError 2", () => {
    try {
      run({ team: [TEAM_URL], concurrency: "abc" });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect((err as CliError).exitCode).toBe(2);
      expect((err as CliError).message).toContain("--concurrency");
    }
  });

  it("non-numeric rpm → CliError 2", () => {
    try {
      run({ team: [TEAM_URL], rpm: "fast" });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect((err as CliError).exitCode).toBe(2);
      expect((err as CliError).message).toContain("--rpm");
    }
  });
});

describe("resolveRunOptions — artifact flags & out", () => {
  it("default opts: pdf+assets on, json/meta/thumbnail on, zip/fig off", () => {
    const r = run({ team: [TEAM_URL] });
    expect(r.opts).toMatchObject({
      pdf: true,
      assets: true,
      json: true,
      meta: true,
      thumbnail: true,
      zip: false,
      fig: false,
      force: false,
    });
  });

  it("--no-pdf / --no-assets flip the respective flags off", () => {
    const r = run({ team: [TEAM_URL], pdf: false, assets: false });
    expect(r.opts.pdf).toBe(false);
    expect(r.opts.assets).toBe(false);
  });

  it("--force sets force", () => {
    expect(run({ team: [TEAM_URL], force: true }).opts.force).toBe(true);
  });

  it("--out sets out and marks outFromFlag; result is always absolute", () => {
    const r = run({ team: [TEAM_URL], out: "/tmp/custom" });
    expect(r.opts.out).toBe("/tmp/custom");
    expect(path.isAbsolute(r.opts.out)).toBe(true);
    expect(r.outFromFlag).toBe(true);
  });

  it("a relative --out is resolved to absolute", () => {
    const r = run({ team: [TEAM_URL], out: "./my-export" });
    expect(path.isAbsolute(r.opts.out)).toBe(true);
    expect(r.opts.out).toBe(path.resolve("./my-export"));
    expect(r.outFromFlag).toBe(true);
  });

  it("default out resolves to absolute <cwd>/figma-export and outFromFlag is false", () => {
    const r = run({ team: [TEAM_URL] });
    expect(path.isAbsolute(r.opts.out)).toBe(true);
    expect(r.opts.out).toBe(path.resolve("./figma-export"));
    expect(r.outFromFlag).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// resolveRunOptions — --pdf-merge-cap flag (fix #1 test d)
// ---------------------------------------------------------------------------

describe("resolveRunOptions — --pdf-merge-cap", () => {
  it("defaults to undefined (step uses its own 400 MB default)", () => {
    const r = run({ team: [TEAM_URL] });
    expect(r.opts.pdfMergeCapMb).toBeUndefined();
  });

  it("parses a valid integer ≥ 50", () => {
    const r = run({ team: [TEAM_URL], pdfMergeCap: "200" });
    expect(r.opts.pdfMergeCapMb).toBe(200);
  });

  it("accepts exactly the minimum (50 MB)", () => {
    const r = run({ team: [TEAM_URL], pdfMergeCap: "50" });
    expect(r.opts.pdfMergeCapMb).toBe(50);
  });

  it("rejects a value below 50 with CliError 2", () => {
    try {
      run({ team: [TEAM_URL], pdfMergeCap: "49" });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(2);
      expect((err as CliError).message).toContain("50");
    }
  });

  it("rejects a non-numeric value with CliError 2", () => {
    try {
      run({ team: [TEAM_URL], pdfMergeCap: "big" });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(2);
      expect((err as CliError).message).toContain("--pdf-merge-cap");
    }
  });

  it("passes pdfMergeCapMb into ResolvedOptions when provided", () => {
    const r = run({ team: [TEAM_URL], pdfMergeCap: "800" });
    expect(r.opts.pdfMergeCapMb).toBe(800);
  });
});

// ---------------------------------------------------------------------------
// resolveRunOptions — --fig / --headed / --fig-timeout
// ---------------------------------------------------------------------------

describe("resolveRunOptions — fig flags", () => {
  it("defaults: fig off, headed off, figTimeoutS=120", () => {
    const r = run({ team: [TEAM_URL] });
    expect(r.opts.fig).toBe(false);
    expect(r.opts.headed).toBe(false);
    expect(r.opts.figTimeoutS).toBe(120);
  });

  it("--fig enables fig", () => {
    expect(run({ team: [TEAM_URL], fig: true }).opts.fig).toBe(true);
  });

  it("--headed sets headed", () => {
    expect(run({ team: [TEAM_URL], headed: true }).opts.headed).toBe(true);
  });

  it.each([
    ["29 → clamp to 30", "29", 30],
    ["30 → 30", "30", 30],
    ["120 → 120", "120", 120],
    ["600 → 600", "600", 600],
    ["601 → clamp to 600", "601", 600],
    ["0 → clamp to 30", "0", 30],
  ])("--fig-timeout %s", (_desc, raw, expected) => {
    expect(run({ team: [TEAM_URL], figTimeout: raw }).opts.figTimeoutS).toBe(
      expected,
    );
  });

  it("non-numeric --fig-timeout → CliError 2", () => {
    try {
      run({ team: [TEAM_URL], figTimeout: "soon" });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect((err as CliError).exitCode).toBe(2);
      expect((err as CliError).message).toContain("--fig-timeout");
    }
  });

  it("empty --fig-timeout falls back to the default (120)", () => {
    expect(run({ team: [TEAM_URL], figTimeout: "" }).opts.figTimeoutS).toBe(
      120,
    );
  });

  it("--fig + --headed + --fig-timeout together", () => {
    const r = run({
      team: [TEAM_URL],
      fig: true,
      headed: true,
      figTimeout: "300",
    });
    expect(r.opts).toMatchObject({ fig: true, headed: true, figTimeoutS: 300 });
  });
});

// ---------------------------------------------------------------------------
// runPipeline calls reporter.abort when runExport rejects
// ---------------------------------------------------------------------------

describe("runPipeline calls reporter.abort on runExport rejection", () => {
  it("calls reporter.abort when runExport throws", async () => {
    const abortCalls: (string | undefined)[] = [];
    const stubReporter = {
      fileStart: () => {},
      step: () => {},
      warn: () => {},
      done: () => {},
      abort: (msg?: string) => {
        abortCalls.push(msg);
      },
    };

    vi.spyOn(configModule, "loadConfig").mockResolvedValue({
      version: 1,
      teams: [{ id: "111111111", name: "T" }],
    });
    vi.spyOn(tokenModule, "resolveToken").mockResolvedValue({
      token: "tok",
      source: "env",
    });
    vi.spyOn(discoveryModule, "discoverTree").mockResolvedValue({
      teams: [
        {
          id: "111111111",
          name: "T",
          projects: [
            {
              id: "p1",
              name: "P",
              files: [
                {
                  key: "AAAAAAAAAAAAAAAA",
                  name: "F",
                  thumbnailUrl: null,
                  lastModified: "2026-01-01T00:00:00Z",
                  lastModifiedSource: "listing",
                  team: { id: "111111111", name: "T" },
                  project: { id: "p1", name: "P" },
                },
              ],
            },
          ],
        },
      ],
      directFiles: [],
      warnings: [],
    });
    vi.spyOn(manifestModule, "openManifest").mockResolvedValue({
      isFresh: async () => false,
      beginFile: async () => ({}),
      markDone: async () => {},
      markSkipped: async () => {},
      save: async () => {},
    });
    vi.spyOn(progressModule, "pickReporter").mockResolvedValue(stubReporter);
    vi.spyOn(pipelineModule, "runExport").mockRejectedValue(
      new Error("pipeline boom"),
    );

    try {
      await runExportAction({ yes: true, team: ["111111111"] });
    } catch {
      // Expected to rethrow.
    }

    expect(abortCalls).toContain("export interrupted");
    vi.restoreAllMocks();
  });
});

// ---------------------------------------------------------------------------
// createSigintHandler — two-signal SIGINT (F16)
// ---------------------------------------------------------------------------

describe("createSigintHandler — two-signal SIGINT", () => {
  it("first signal aborts the controller with a CancelledError (no exit)", () => {
    const controller = new AbortController();
    const exitCodes: number[] = [];
    const exit = ((code: number) => {
      exitCodes.push(code);
      return undefined as never;
    }) as (code: number) => never;

    const reasons: unknown[] = [];
    controller.signal.addEventListener("abort", () =>
      reasons.push(controller.signal.reason),
    );

    const { handler, state } = createSigintHandler(controller, exit);
    handler();

    expect(controller.signal.aborted).toBe(true);
    expect((reasons[0] as Error).name).toBe("CancelledError");
    expect(state.count).toBe(1);
    // No hard exit on the first signal.
    expect(exitCodes).toEqual([]);
  });

  it("second signal hard-exits 130", () => {
    const controller = new AbortController();
    const exitCodes: number[] = [];
    const exit = ((code: number) => {
      exitCodes.push(code);
      return undefined as never;
    }) as (code: number) => never;

    const { handler, state } = createSigintHandler(controller, exit);
    handler(); // first → abort
    handler(); // second → hard exit

    expect(state.count).toBe(2);
    expect(exitCodes).toEqual([130]);
  });

  it("aborts exactly once even across repeated signals", () => {
    const controller = new AbortController();
    let aborts = 0;
    controller.signal.addEventListener("abort", () => {
      aborts += 1;
    });
    const exit = (() => undefined as never) as (code: number) => never;

    const { handler } = createSigintHandler(controller, exit);
    handler();
    handler();
    handler();

    // The signal can only fire its abort event once.
    expect(aborts).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// makeFigFactory: NO session file → fail-fast FigAuthError (M6). This never
// loads playwright — the factory returns the no-session stub when the session
// file is absent, so ensureReady rejects with the run-login guidance.
// ---------------------------------------------------------------------------

describe("makeFigFactory — no session file", () => {
  let prevXdg: string | undefined;
  let cfgDir: string;

  beforeEach(async () => {
    // Point the config dir at a fresh empty temp dir so sessionFilePath() can't
    // find a session — guaranteeing the no-session branch (no browser launch).
    prevXdg = process.env.XDG_CONFIG_HOME;
    cfgDir = await mkdtemp(path.join(tmpdir(), "fe-nosession-"));
    process.env.XDG_CONFIG_HOME = cfgDir;
  });
  afterEach(async () => {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    await rm(cfgDir, { recursive: true, force: true });
  });

  it("returns a downloader whose ensureReady rejects FigAuthError (names login --browser)", async () => {
    const factory = makeFigFactory(
      defaultOptions({ fig: true }),
      new RecordingReporter(),
    );
    const downloader = await factory();

    // ensureReady fails fast with auth guidance — and no playwright was imported
    // (the stub is pure; constructing it never touches playwright-core).
    await expect(downloader.ensureReady()).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof FigAuthError &&
        /login --browser/.test((e as Error).message),
    );
    // downloadFig is equally fatal, and close() is a safe no-op.
    await expect(
      downloader.downloadFig("anyKey", "/tmp/x.fig"),
    ).rejects.toBeInstanceOf(FigAuthError);
    await expect(downloader.close()).resolves.toBeUndefined();
  });
});
