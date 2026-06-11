/**
 * The default `export` command: the real entry point for the tool.
 *
 * Two paths converge on one pipeline:
 *  - Non-interactive (`--yes` or no TTY): refs come entirely from flags/config;
 *    a missing token is a hard AuthError(3); selection is implicitly "all".
 *  - Interactive (TTY, no `--yes`): {@link runWizard} drives token onboarding,
 *    team onboarding, discovery, and scope selection.
 *
 * {@link resolveRunOptions} is the PURE core (no I/O): it parses + validates
 * flags against the loaded config + env and produces the {@link ResolvedOptions}
 * plus the resolved refs and selection. The command shell wires token I/O,
 * the limiter/API, discovery, planning, the manifest, and the export run.
 */

import { existsSync } from "node:fs";
import path from "node:path";
import type { Command } from "commander";
import { createApi } from "../api/client.js";
import { createLimiter } from "../api/limiter.js";
import type { Config } from "../config/config.js";
import { loadConfig } from "../config/config.js";
import { sessionFilePath } from "../config/paths.js";
import { resolveToken } from "../config/token.js";
import { discoverTree } from "../core/discover.js";
import { REGISTERED_KINDS } from "../core/export-file.js";
import { openManifest, readManifestDoc } from "../core/manifest.js";
import { runExport } from "../core/pipeline.js";
import { buildPlan } from "../core/plan.js";
import {
  describeRefFormats,
  parseFileRef,
  parseTeamRef,
} from "../core/refs.js";
import { zipExport } from "../core/zip.js";
import type { FigDownloader } from "../fig/downloader.js";
import { FigAuthError } from "../fig/downloader.js";
import { createPlaywrightFigDownloader } from "../fig/playwright.js";
import type {
  ArtifactKind,
  DiscoveredTree,
  PlannedFile,
  Reporter,
  ResolvedOptions,
} from "../types.js";
import { estimateRun, pickReporter } from "../ui/progress.js";
import { describeExportPlan, runWizard } from "../ui/wizard.js";
import { CancelledError, CliError, DiscoveryError } from "../util/errors.js";
import { expandTilde } from "../util/fs.js";

const DEFAULT_OUT = "./figma-export";
const DEFAULT_CONCURRENCY = 2;
const CONCURRENCY_MIN = 1;
const CONCURRENCY_MAX = 8;
const DEFAULT_RPM = 10;
const RPM_MIN = 5;
const RPM_MAX = 30;
const DEFAULT_PDF_MERGE_CAP_MB = 400;
const PDF_MERGE_CAP_MIN_MB = 50;
const DEFAULT_FIG_TIMEOUT_S = 120;
const FIG_TIMEOUT_MIN_S = 30;
const FIG_TIMEOUT_MAX_S = 600;

/** Raw flag values exactly as Commander hands them back. */
export interface RawFlags {
  all?: boolean;
  team?: string[];
  file?: string[];
  out?: string;
  /** `--no-pdf` flips this to false; default true. */
  pdf?: boolean;
  /** `--no-assets` flips this to false; default true. */
  assets?: boolean;
  force?: boolean;
  concurrency?: string;
  rpm?: string;
  yes?: boolean;
  /** Raw string from --pdf-merge-cap <mb>; validated in resolveRunOptions. */
  pdfMergeCap?: string;
  /** `--fig` enables the true .fig browser download (default false). */
  fig?: boolean;
  /** `--headed` shows the browser window during .fig automation. */
  headed?: boolean;
  /** Raw string from --fig-timeout <s>; clamped in resolveRunOptions. */
  figTimeout?: string;
  /** `--zip` bundles the finished export into a sibling `<out>.zip`. */
  zip?: boolean;
}

/** Result of resolving flags against config + env (no token, no I/O). */
export interface ResolvedRun {
  opts: ResolvedOptions;
  /** Team ids to export (post-precedence: flags OR config, never merged). */
  teamRefs: string[];
  /** File keys to export (from `--file`). */
  fileRefs: string[];
  /** "all" when the run is non-interactive or `--all`; undefined → ask. */
  selection: "all" | undefined;
  /** Whether `--out` was explicitly supplied (suppresses the wizard prompt). */
  outFromFlag: boolean;
  /** Whether `--zip` was explicitly supplied (suppresses the wizard prompt). */
  zipFromFlag: boolean;
  /** Effective non-interactive flag (true under `--yes`). */
  yes: boolean;
}

/**
 * Parse `<n>` as an integer and clamp to `[min, max]`. A non-numeric value is a
 * usage error (CliError 2). Empty/undefined falls back to `fallback`.
 */
function parseClampedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  flag: string,
): number {
  if (raw === undefined || raw === "") return fallback;
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new CliError(`${flag} must be an integer (got "${raw}")`, 2);
  }
  const n = Number.parseInt(raw, 10);
  return Math.min(max, Math.max(min, n));
}

/**
 * Resolve a list of refs with a parser, collecting parse failures into one
 * CliError(2) that names every bad ref and the accepted formats.
 */
function resolveRefs(
  raws: string[],
  parse: (s: string) => string | null,
  noun: string,
): string[] {
  const out: string[] = [];
  const bad: string[] = [];
  for (const raw of raws) {
    const parsed = parse(raw);
    if (parsed === null) bad.push(raw);
    else out.push(parsed);
  }
  if (bad.length > 0) {
    throw new CliError(
      `invalid ${noun} ref(s): ${bad.join(", ")} — ${describeRefFormats()}`,
      2,
    );
  }
  return out;
}

/**
 * PURE resolution of run options from raw flags, the loaded config, and the
 * environment. No I/O, no token resolution — those are the command's job.
 *
 * Precedence:
 *  - teams: `--team` flags (parsed) OVERRIDE `config.teams` (never merged).
 *  - files: `--file` flags (parsed).
 *  - `--yes` implies `--all` and REQUIRES ≥1 team or file ref afterwards.
 *  - `--no-pdf` / `--no-assets` flip the respective artifact flags off.
 *  - concurrency/rpm are integer-parsed and clamped (non-numeric → CliError 2).
 *  - `--fig` enables the browser .fig download; `--headed` shows the window;
 *    `--fig-timeout <s>` clamps the per-file canvas wait to [30, 600].
 *  - `--zip` bundles the finished export into a sibling `<out>.zip`. The
 *    interactive wizard asks (default no) only when the flag is absent.
 */
export function resolveRunOptions(
  rawFlags: RawFlags,
  config: Config,
  env: NodeJS.ProcessEnv,
): ResolvedRun {
  void env; // token/env precedence is handled by the command, not here.

  const yes = rawFlags.yes === true;

  // Refs: flags take precedence over config; the two are never merged.
  const teamFlagRefs = resolveRefs(rawFlags.team ?? [], parseTeamRef, "team");
  const fileFlagRefs = resolveRefs(rawFlags.file ?? [], parseFileRef, "file");

  const teamRefs =
    teamFlagRefs.length > 0
      ? teamFlagRefs
      : (config.teams ?? []).map((t) => t.id);
  const fileRefs = fileFlagRefs;

  // Non-interactive runs must already know what to export.
  if (yes && teamRefs.length === 0 && fileRefs.length === 0) {
    throw new CliError(
      "no teams configured; pass --team or run interactively first",
      2,
    );
  }

  const concurrency = parseClampedInt(
    rawFlags.concurrency,
    DEFAULT_CONCURRENCY,
    CONCURRENCY_MIN,
    CONCURRENCY_MAX,
    "--concurrency",
  );
  const rpm = parseClampedInt(
    rawFlags.rpm,
    DEFAULT_RPM,
    RPM_MIN,
    RPM_MAX,
    "--rpm",
  );

  // --pdf-merge-cap: must be an integer ≥ 50; below-minimum is a usage error
  // (not a silent clamp) because a very low cap will always keep parts unmerged
  // and is almost certainly a mistake.
  let pdfMergeCapMb: number | undefined;
  if (rawFlags.pdfMergeCap !== undefined && rawFlags.pdfMergeCap !== "") {
    if (!/^-?\d+$/.test(rawFlags.pdfMergeCap.trim())) {
      throw new CliError(
        `--pdf-merge-cap must be an integer (got "${rawFlags.pdfMergeCap}")`,
        2,
      );
    }
    const capMb = Number.parseInt(rawFlags.pdfMergeCap, 10);
    if (capMb < PDF_MERGE_CAP_MIN_MB) {
      throw new CliError(
        `--pdf-merge-cap must be ≥ ${PDF_MERGE_CAP_MIN_MB} MB (got ${capMb})`,
        2,
      );
    }
    pdfMergeCapMb = capMb;
  }

  // --fig-timeout: integer seconds, clamped to [30, 600] (mirrors concurrency/rpm).
  const figTimeoutS = parseClampedInt(
    rawFlags.figTimeout,
    DEFAULT_FIG_TIMEOUT_S,
    FIG_TIMEOUT_MIN_S,
    FIG_TIMEOUT_MAX_S,
    "--fig-timeout",
  );

  const outFromFlag = rawFlags.out !== undefined;
  const out =
    rawFlags.out !== undefined
      ? path.resolve(expandTilde(rawFlags.out))
      : path.resolve(DEFAULT_OUT);

  // `--all` OR `--yes` → export everything; otherwise the wizard asks.
  const selection: "all" | undefined =
    rawFlags.all === true || yes ? "all" : undefined;

  const opts: ResolvedOptions = {
    out,
    zip: rawFlags.zip === true,
    fig: rawFlags.fig === true,
    pdf: rawFlags.pdf !== false,
    assets: rawFlags.assets !== false,
    json: true,
    meta: true,
    thumbnail: true,
    force: rawFlags.force === true,
    concurrency,
    rpm,
    headed: rawFlags.headed === true,
    figTimeoutS,
    ...(pdfMergeCapMb !== undefined ? { pdfMergeCapMb } : {}),
  };

  return {
    opts,
    teamRefs,
    fileRefs,
    selection,
    outFromFlag,
    zipFromFlag: rawFlags.zip !== undefined,
    yes,
  };
}

/**
 * Build the two-signal SIGINT handler for a run (F16).
 *
 * First Ctrl-C → cooperative cancel: abort the controller with a
 * {@link CancelledError}, so the pipeline tears down in-flight work, flushes
 * partial state, and unwinds to exit 130. A second Ctrl-C (the user is impatient
 * / a wedged teardown) → HARD exit 130 immediately via `process.exit`, skipping
 * any further cleanup.
 *
 * Returned as a `{ handler, state }` pair (rather than wired to `process`
 * inline) so it is unit-testable: a test can call `handler()` once and twice and
 * assert the abort-then-hard-exit behaviour while spying on `process.exit`. The
 * caller is responsible for `process.on("SIGINT", handler)` and removing it on
 * completion.
 *
 * `exit` is injected (defaults to `process.exit`) purely so tests can capture
 * the hard-exit without killing the test runner.
 */
export function createSigintHandler(
  controller: AbortController,
  exit: (code: number) => never = process.exit,
): { handler: () => void; state: { count: number } } {
  const state = { count: 0 };
  const handler = (): void => {
    state.count += 1;
    if (state.count === 1) {
      // First signal: cooperative cancel.
      controller.abort(new CancelledError());
      return;
    }
    // Second (or later) signal: stop waiting for graceful teardown — hard exit
    // with the conventional SIGINT code so the shell sees 130. process.exit
    // skips our finally; Playwright's own signal/exit hooks reap the browser.
    exit(130);
  };
  return { handler, state };
}

/** Count files whose every ENABLED artifact kind is already fresh. */
async function countUnchanged(
  plan: PlannedFile[],
  enabledKinds: ArtifactKind[],
  isFresh: (file: PlannedFile, kind: ArtifactKind) => Promise<boolean>,
): Promise<number> {
  let unchanged = 0;
  for (const file of plan) {
    let allFresh = true;
    for (const kind of enabledKinds) {
      if (!(await isFresh(file, kind))) {
        allFresh = false;
        break;
      }
    }
    if (allFresh) unchanged += 1;
  }
  return unchanged;
}

/**
 * The artifact kinds that are both enabled by opts AND have a registered step
 * implementation, in canonical order.
 *
 * Intersecting with REGISTERED_KINDS ensures the resume-notice freshness check
 * only considers kinds whose steps actually run in the current phase. Without
 * this intersection, opts-enabled kinds like `pdf`/`assets` (whose steps are
 * deferred to phases 7-8) would always appear non-fresh, suppressing the
 * "{n} of {N} unchanged — skipping" notice entirely.
 *
 * When phases 7-8-9 extend the step registry, REGISTERED_KINDS automatically
 * expands — no changes needed here.
 */
function enabledKinds(opts: ResolvedOptions): ArtifactKind[] {
  const registeredSet = new Set<ArtifactKind>(REGISTERED_KINDS);
  const kinds: ArtifactKind[] = [];
  if (opts.meta && registeredSet.has("meta")) kinds.push("meta");
  if (opts.thumbnail && registeredSet.has("thumbnail")) kinds.push("thumbnail");
  if (opts.json && registeredSet.has("json")) kinds.push("json");
  if (opts.pdf && registeredSet.has("pdf")) kinds.push("pdf");
  if (opts.assets && registeredSet.has("assets")) kinds.push("assets");
  if (opts.fig && registeredSet.has("fig")) kinds.push("fig");
  return kinds;
}

/**
 * A downloader-shaped stub that fails fast with {@link FigAuthError} — used when
 * `--fig` is set but no session file exists. Returning this (instead of the real
 * browser downloader) means we never launch a browser just to discover there's
 * no session: the fig lane's first `ensureReady()` fails fast and marks every
 * file's fig artifact "failed" with the run-login guidance, while the REST lane
 * runs unaffected. (The `--yes --fig` missing-session case lands here.)
 */
function noSessionFigDownloader(): FigDownloader {
  return {
    ensureReady: () => Promise.reject(new FigAuthError()),
    downloadFig: () => Promise.reject(new FigAuthError()),
    close: () => Promise.resolve(),
  };
}

/**
 * Build the memoized {@link FigDownloader} factory for the pipeline's fig lane.
 *
 * Memoized: the first call constructs ONE downloader (the real playwright one
 * when a session file exists, else the fail-fast stub above) and every later
 * call returns it — so a single browser is shared across all files and the
 * pipeline can close it exactly once. The factory is only ever invoked from the
 * fig lane, so a non-fig run never reaches playwright at all.
 */
export function makeFigFactory(
  opts: ResolvedOptions,
  reporter: Reporter,
): () => Promise<FigDownloader> {
  let instance: FigDownloader | undefined;
  return () => {
    if (instance) return Promise.resolve(instance);
    const sessionPath = sessionFilePath();
    instance = existsSync(sessionPath)
      ? createPlaywrightFigDownloader({
          headed: opts.headed,
          figTimeoutS: opts.figTimeoutS,
          sessionPath,
          report: reporter,
        })
      : noSessionFigDownloader();
    return Promise.resolve(instance);
  };
}

/**
 * Drive planning → manifest → export and return the process exit code (1 iff
 * any file recorded an error, else 0; empty plan → 0 after a "nothing selected"
 * notice). Shared by both the interactive and non-interactive paths.
 */
async function runPipeline(args: {
  tree: DiscoveredTree;
  selection: Set<string> | "all";
  opts: ResolvedOptions;
  api: ReturnType<typeof createApi>;
  signal: AbortSignal;
  yes: boolean;
  /**
   * Message sinks. `info` is a mid-flow line (echo + resume notice); `outro` is
   * the single terminal line (interactive → clack.outro closes the session;
   * non-interactive → console.log).
   */
  notify: {
    info: (msg: string) => void;
    outro: (msg: string) => void;
  };
}): Promise<number> {
  const { tree, selection, opts, api, signal, notify } = args;

  const plan = buildPlan(tree, selection, opts.out);
  if (plan.length === 0) {
    notify.outro("nothing selected");
    return 0;
  }

  notify.info(describeExportPlan(opts, opts.out));

  const manifest = await openManifest(opts.out);

  // Resume notice: how many files are entirely up to date already.
  // Computed BEFORE the estimate so the estimate reflects the real remaining
  // work (not the total plan length, which is misleading on a resume).
  const kinds = enabledKinds(opts);
  let unchanged = 0;
  if (!opts.force) {
    unchanged = await countUnchanged(plan, kinds, (f, k) =>
      manifest.isFresh(f, k),
    );
    if (unchanged > 0) {
      notify.info(
        `${unchanged} of ${plan.length} unchanged — skipping (use --force)`,
      );
    }
  }

  // Upfront, rough wall-time estimate so a user can decide whether to wait.
  // Uses the REMAINING file count (plan minus already-fresh) so a resume shows
  // a realistic figure rather than the full original plan size.
  const remainingCount = opts.force ? plan.length : plan.length - unchanged;
  notify.info(estimateRun(remainingCount, opts));

  const reporter = await pickReporter({ yes: args.yes });

  // When .fig is enabled, build the memoized downloader factory the pipeline's
  // fig lane uses. The factory is the single dependency boundary to playwright:
  // it is only ever called from the fig lane (so a non-fig run never loads it).
  const fig = opts.fig ? makeFigFactory(opts, reporter) : undefined;

  // Wall-clock anchor for the summary's duration line (covers BOTH lanes plus
  // any browser work, unlike the per-file durations summed in the table).
  const runStart = Date.now();
  let results: Awaited<ReturnType<typeof runExport>>;
  try {
    results = await runExport(plan, {
      api,
      opts,
      manifest,
      report: reporter,
      signal,
      ...(fig ? { fig } : {}),
    });
  } catch (err) {
    reporter.abort?.("export interrupted");
    throw err;
  }

  // reporter.done prints the summary table; the terminal outro closes the run
  // (and, interactively, the clack session) with a one-line verdict.
  reporter.done(results, { wallMs: Date.now() - runStart });
  const failed = results.filter((r) => r.errors.length > 0).length;

  // --zip: bundle the finished export into a sibling `<out>.zip` (overwriting any
  // prior archive atomically). Runs after a completed run REGARDLESS of failures
  // (a partial export is still worth shipping), but NEVER when the run was
  // cancelled — `runExport` would have thrown on abort and never reached here, so
  // reaching this point already means "not cancelled". A zip failure is fatal
  // (CliError 2 from zipExport); a manifest that vanished/corrupted is a warning.
  let zipNote = "";
  if (opts.zip) {
    const destZip = `${opts.out}.zip`;
    const doc = await readManifestDoc(opts.out);
    if (doc === null) {
      reporter.warn(`zip skipped: no readable manifest at ${opts.out}`);
    } else {
      const { bytes, entries } = await zipExport(opts.out, doc, destZip, (m) =>
        reporter.warn(m),
      );
      zipNote = ` · zipped ${entries} file${
        entries === 1 ? "" : "s"
      } → ${destZip} (${formatBytes(bytes)})`;
      notify.info(`Zip written: ${destZip} (${formatBytes(bytes)})`);
    }
  }

  notify.outro(
    (failed > 0
      ? `Done with ${failed} failed file${failed === 1 ? "" : "s"} → ${opts.out}`
      : `Done → ${opts.out}`) + zipNote,
  );

  return failed > 0 ? 1 : 0;
}

/** Render a byte count as a compact "1.2 MB" / "812 KB" / "42 B". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}

/** Register the default (export) action on the program. */
export function registerExportCommand(program: Command): void {
  program
    .option("--all", "export every discoverable file without prompting")
    .option(
      "--team <ref...>",
      "team URL or id to export (repeatable); overrides saved teams",
    )
    .option("--file <ref...>", "file URL or key to export (repeatable)")
    .option("--out <dir>", `output directory (default: ${DEFAULT_OUT})`)
    .option("--no-pdf", "skip PDF export")
    .option("--no-assets", "skip image-asset export")
    .option("--force", "re-export everything, ignoring the manifest")
    .option(
      "--concurrency <n>",
      `files exported in parallel (${CONCURRENCY_MIN}-${CONCURRENCY_MAX})`,
      String(DEFAULT_CONCURRENCY),
    )
    .option(
      "--rpm <n>",
      `Figma API requests per minute (${RPM_MIN}-${RPM_MAX})`,
      String(DEFAULT_RPM),
    )
    .option("--yes", "non-interactive: accept defaults, export all, no prompts")
    .option(
      "--pdf-merge-cap <mb>",
      `max summed PDF part size before keeping parts unmerged (≥ ${PDF_MERGE_CAP_MIN_MB} MB, default ${DEFAULT_PDF_MERGE_CAP_MB})`,
    )
    .option(
      "--fig",
      "also download the true .fig binary via browser automation (needs `login --browser`; the interactive wizard asks and defaults to yes)",
    )
    .option("--headed", "show the browser window during .fig automation")
    .option(
      "--fig-timeout <s>",
      `bounds the per-file editor-load AND download waits for .fig download (${FIG_TIMEOUT_MIN_S}-${FIG_TIMEOUT_MAX_S}s, default ${DEFAULT_FIG_TIMEOUT_S})`,
    )
    .option(
      "--zip",
      "after the export, bundle it into a sibling <out>.zip (the interactive wizard asks, defaulting to no)",
    )
    .action(async (rawFlags: RawFlags) => {
      const exitCode = await runExportAction(rawFlags);
      // Propagate a non-zero pipeline exit code through commander → runCli by
      // throwing a CliError carrying that code (runCli returns err.exitCode).
      // Exit 1 here means "some files failed"; the summary table + errors.log
      // already explained what, so no extra message is printed.
      if (exitCode !== 0) {
        throw new CliError("some files failed to export", exitCode);
      }
    });
}

/**
 * The export action body, extracted so the exit code is explicit and testable.
 * Returns the desired process exit code; throws CliError subclasses (AuthError,
 * DiscoveryError, CancelledError) which runCli maps to their own exit codes.
 */
export async function runExportAction(rawFlags: RawFlags): Promise<number> {
  const config = await loadConfig();
  const resolved = resolveRunOptions(rawFlags, config, process.env);
  const { opts } = resolved;

  // Decide interactive vs non-interactive. Non-interactive when --yes OR no TTY.
  const interactive = !resolved.yes && Boolean(process.stdin.isTTY);

  // `--headed` only affects the .fig browser automation. On the non-interactive
  // path without `--fig` it is inert — warn rather than silently ignore it. An
  // interactive run can still enable fig via the wizard, so we don't warn there.
  if (rawFlags.headed === true && !opts.fig && !interactive) {
    process.stderr.write("warning: --headed has no effect without --fig\n");
  }

  // Two-signal SIGINT (F16): the FIRST Ctrl-C aborts cooperatively (the pipeline
  // tears down in-flight work and unwinds to exit 130 via runCli); a SECOND
  // Ctrl-C hard-exits 130 immediately. We register with `process.on` (not
  // `once`) so the second signal is still delivered, and remove it on completion.
  const controller = new AbortController();
  const { handler: onSigint } = createSigintHandler(controller);
  process.on("SIGINT", onSigint);

  try {
    const limiter = createLimiter({ rpm: opts.rpm });
    const makeApi = (token: string) =>
      createApi({ token, limiter, signal: controller.signal });

    if (interactive) {
      const clack = await import("@clack/prompts");
      try {
        const wizard = await runWizard({
          clack,
          createApi: makeApi,
          teamRefs: resolved.teamRefs,
          fileRefs: resolved.fileRefs,
          out: opts.out,
          outFromFlag: resolved.outFromFlag,
          zipFromFlag: resolved.zipFromFlag,
          zip: opts.zip,
          signal: controller.signal,
        });

        // The wizard owns the fig + zip decisions interactively (it may have just
        // run a browser login); fold them into the resolved opts before the run.
        const finalOpts: ResolvedOptions = {
          ...opts,
          out: wizard.out,
          fig: wizard.fig,
          zip: wizard.zip,
        };
        return await runPipeline({
          tree: wizard.tree,
          selection: wizard.selection,
          opts: finalOpts,
          api: wizard.api,
          signal: controller.signal,
          yes: false,
          notify: {
            info: (m) => clack.log.info(m),
            outro: (m) => clack.outro(m),
          },
        });
      } catch (err) {
        // Surface DiscoveryError warnings before the cancel frame.
        if (err instanceof DiscoveryError) {
          for (const w of err.warnings) {
            clack.log.error(`discovery: ${w}`);
          }
        }
        // Give clack a clean cancel frame before runCli maps the exit code.
        if (err instanceof CancelledError) clack.cancel("Cancelled.");
        throw err;
      }
    }

    // Non-interactive: resolve the token (missing → AuthError 3), discover once.
    const { token } = await resolveToken({ interactive: false });
    const api = createApi({ token, limiter, signal: controller.signal });
    const tree = await discoverTree(api, {
      teamIds: resolved.teamRefs,
      fileKeys: resolved.fileRefs,
    });
    for (const w of tree.warnings) {
      console.log(`warning: ${w}`);
    }

    const code = await runPipeline({
      tree,
      selection: resolved.selection ?? "all",
      opts,
      api,
      signal: controller.signal,
      yes: true,
      notify: {
        info: (m) => console.log(m),
        outro: (m) => console.log(m),
      },
    });
    return code;
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
}
