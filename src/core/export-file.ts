/**
 * Export one file: run each enabled artifact step in a fixed order, honouring
 * the manifest for resume/freshness, isolating per-step failures, and always
 * propagating cancellation.
 *
 * Step registry: a data-driven array of `{ kind, enabled, run }`. `meta`,
 * `thumbnail`, and `json` are wired here; `pdf`/`assets`/`fig` slots are added
 * in later phases by extending this array — the surrounding loop is agnostic.
 *
 * Per step:
 *  - Fresh check: if `isFresh && !force`, the artifact is up to date → state
 *    "fresh" (no work, no report-running).
 *  - Otherwise: report "running", run the step, then on success record the
 *    artifact (markDone, or markSkipped when the step returns `{ skipped }`).
 *  - On error: cancellation re-throws (aborts the whole export); a DISK-FULL
 *    error (ENOSPC/EDQUOT) ALSO re-throws — as `CliError("disk full …", 2)` —
 *    because it is not per-file recoverable (every later write would fail the
 *    same way). Any OTHER error is recorded in `FileResult.errors` with state
 *    "failed" and NO manifest entry is written, so a later resume retries it.
 *    Steps are independent — a meta failure must not block thumbnail or json.
 *
 * Drain contract (changed in phase 10): `exportFile` now rejects on TWO classes
 * of error — cancellation (as before) AND disk-full (new). Both rejections are
 * caught by the two-lane pipeline's `Promise.allSettled`, which lets every other
 * file's in-flight work settle (temp-file cleanup) BEFORE surfacing the fatal
 * disk-full `CliError(2)`. A non-cancellation, non-disk-full step error is still
 * captured in the FileResult and never rejects the file.
 */

import { runAssetsStep } from "../steps/assets.js";
import { runDocumentStep } from "../steps/document.js";
import { runMetaStep } from "../steps/meta.js";
import { runPdfStep } from "../steps/pdf.js";
import { runThumbnailStep } from "../steps/thumbnail.js";
import type {
  ArtifactKind,
  ArtifactState,
  ExportContext,
  FileResult,
  PlannedFile,
} from "../types.js";
import {
  CancelledError,
  CliError,
  isAbortError,
  isDiskFullError,
} from "../util/errors.js";
import { ensureDir, sanitizeName } from "../util/fs.js";

/** Outcome a step hands back: produced (with metrics) or intentionally skipped. */
type StepOutcome =
  | {
      kind: "done";
      bytes?: number;
      count?: number;
      pages?: number;
      /** Frames the pdf step dropped (null render / corrupt part). */
      skippedFrames?: number;
      /** Relative primary-artifact filename (pdf), recorded for freshness. */
      path?: string;
      /** Free-form note (e.g. pdf merge-cap), surfaced in the manifest. */
      note?: string;
      /**
       * Per-ref download failures tolerated in a partial assets run. Recorded
       * in the manifest so isFresh treats the artifact as stale until gaps fill.
       */
      skippedAssets?: number;
    }
  | { kind: "skipped"; reason: string };

interface StepDef {
  kind: ArtifactKind;
  enabled: boolean;
  run(ctx: ExportContext, file: PlannedFile): Promise<StepOutcome>;
}

/** Re-throw cancellation; classify everything else as a per-step failure. */
function isCancellation(err: unknown): boolean {
  return isAbortError(err) || err instanceof CancelledError;
}

/**
 * Rethrow `err` if it is FATAL to the whole run, leaving recoverable errors to
 * be captured per-file. Two fatal classes:
 *  - cancellation (abort/CancelledError) — rethrown unchanged so the abort
 *    reason / exit 130 is preserved.
 *  - disk-full (ENOSPC/EDQUOT) — rethrown as a fresh `CliError(2)` so the run
 *    aborts with the documented "disk full" message and exit code (F20).
 * Returns normally for everything else (the caller records the per-file error).
 */
function rethrowIfFatal(err: unknown): void {
  if (isCancellation(err)) throw err;
  if (isDiskFullError(err)) {
    throw new CliError(
      "out of disk space — aborting run. Free up space (or pass a different --out on a larger volume) and re-run; the manifest lets it resume where it stopped.",
      2,
    );
  }
}

/** Throw the run's abort reason (or a CancelledError) iff the signal aborted. */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new CancelledError();
}

/**
 * The artifact kinds that have registered step implementations in the current
 * phase, in registry order.
 *
 * This is the single source of truth for which kinds are active: `buildRegistry`
 * below reads this array so the two stay in sync automatically. When phases 7-8-9
 * add pdf/assets/fig steps they extend BOTH this array AND buildRegistry in one
 * edit — the resume-notice and freshness logic in export.ts pick up the change
 * with no further updates.
 *
 * Purpose: the resume-notice freshness check in export.ts intersects opts-enabled
 * kinds with this set so that deferred kinds (pdf/assets/fig) never suppress the
 * "{n} of {N} unchanged — skipping" notice before their steps land.
 */
export const REGISTERED_KINDS: readonly ArtifactKind[] = [
  "meta",
  "thumbnail",
  "json",
  "pdf",
  "assets",
  // `fig` has a registered implementation, but it runs in the pipeline's
  // separate serial FIG lane (browser-bound) — NOT in `buildRegistry` below.
  // It belongs here so the resume-notice/describeExportPlan logic counts it.
  "fig",
] as const;

function buildRegistry(ctx: ExportContext): StepDef[] {
  // Keep the entries here in the same order as REGISTERED_KINDS above.
  return [
    {
      kind: "meta",
      enabled: ctx.opts.meta,
      async run(c, f) {
        const { bytes } = await runMetaStep(c, f);
        return { kind: "done", bytes };
      },
    },
    {
      kind: "thumbnail",
      enabled: ctx.opts.thumbnail,
      async run(c, f) {
        const r = await runThumbnailStep(c, f);
        return "skipped" in r
          ? { kind: "skipped", reason: r.skipped }
          : { kind: "done", bytes: r.bytes };
      },
    },
    {
      kind: "json",
      enabled: ctx.opts.json,
      async run(c, f) {
        const { bytes } = await runDocumentStep(c, f);
        return { kind: "done", bytes };
      },
    },
    {
      kind: "pdf",
      enabled: ctx.opts.pdf,
      async run(c, f) {
        const r = await runPdfStep(c, f, {
          maxMergeBytes:
            c.opts.pdfMergeCapMb !== undefined
              ? c.opts.pdfMergeCapMb * 1_000_000
              : undefined,
        });
        if ("skipped" in r) return { kind: "skipped", reason: r.skipped };
        return {
          kind: "done",
          bytes: r.bytes,
          pages: r.pages,
          skippedFrames: r.skippedFrames,
          // A merged PDF has a single primary file (used for freshness); kept-
          // unmerged parts have no single file, so we record a note instead.
          ...(r.merged ? { path: `${sanitizeName(f.name)}.pdf` } : {}),
          ...(!r.merged && r.capNote !== undefined ? { note: r.capNote } : {}),
        };
      },
    },
    {
      kind: "assets",
      enabled: ctx.opts.assets,
      async run(c, f) {
        const r = await runAssetsStep(c, f);
        if ("skipped" in r) return { kind: "skipped", reason: r.skipped };
        // Warn about individual asset failures; the artifact is still done.
        if (r.skippedAssets > 0) {
          c.report.warn(
            `assets: ${r.skippedAssets} asset(s) failed to download`,
          );
        }
        return {
          kind: "done",
          count: r.count,
          bytes: r.bytes,
          // Record a path for freshness only when there are actual assets
          // (an empty run has no directory to verify on disk).
          ...(r.count > 0 ? { path: "assets/images" } : {}),
          ...(r.skippedAssets > 0
            ? {
                note: `${r.skippedAssets} asset(s) failed`,
                // Pass through so isFresh treats this artifact as stale and
                // the next run re-attempts the missing refs.
                skippedAssets: r.skippedAssets,
              }
            : {}),
        };
      },
    },
    // NOTE: `fig` is intentionally NOT a registry entry — it runs in the
    // pipeline's separate serial FIG lane so the browser can't gate REST work.
  ];
}

/**
 * Outcome handed to {@link ExportFileHooks.onBegun}: did the file's setup
 * (ensureDir + beginFile) succeed? `{ ok: false }` means the manifest entry was
 * NEVER reconciled (an EACCES/ENOSPC etc. threw before/at beginFile), so the fig
 * lane must NOT attempt a download for this file — there is no on-disk dir to
 * write into and the REST lane is about to reject for it.
 */
export type BegunOutcome = { ok: true } | { ok: false };

/** Optional lifecycle hooks for {@link exportFile} (used by the two-lane pipeline). */
export interface ExportFileHooks {
  /**
   * Fired EXACTLY ONCE, always — in a `finally` around the setup block — so the
   * fig lane's barrier can never hang even when `ensureDir`/`beginFile` throws.
   *
   * On success it fires AFTER `beginFile` reconciled this file's manifest entry
   * (directory rename done, stale artifacts cleared, identity upserted), so the
   * fig lane's `markDone("fig")` can never be wiped by the `beginFile`
   * artifact-clear. The outcome tells the fig lane whether setup succeeded.
   * Errors thrown by the hook itself are ignored.
   */
  onBegun?: (outcome: BegunOutcome) => void;
}

export async function exportFile(
  ctx: ExportContext,
  file: PlannedFile,
  hooks: ExportFileHooks = {},
): Promise<FileResult> {
  const start = Date.now();
  const artifacts: Partial<Record<ArtifactKind, ArtifactState>> = {};
  const errors: FileResult["errors"] = [];

  // If the run was already cancelled before this (possibly queued) file got its
  // turn, bail before touching the filesystem or manifest.
  throwIfAborted(ctx.signal);

  // Setup: create the output dir and reconcile the manifest entry. This MUST
  // always tell the fig lane whether it succeeded — if ensureDir/beginFile
  // throws (EACCES/ENOSPC), the fig lane's barrier would otherwise await this
  // file's deferred FOREVER and Promise.all would never settle. So fire onBegun
  // in a `finally` with an { ok } outcome no matter what.
  //
  // A NON-cancellation setup failure is recorded as a file-level error and we
  // return a FileResult right here (no steps run) — exportFile rejects ONLY on
  // cancellation, so the two-lane pipeline keeps draining and resolves. The fig
  // lane, seeing { ok: false }, marks this file's fig "failed" without a download.
  let renamedFrom: string | undefined;
  let orphanedDir: string | undefined;
  let setupOk = false;
  let setupError: unknown;
  try {
    await ensureDir(file.dir);
    const reconciled = await ctx.manifest.beginFile(file);
    renamedFrom = reconciled.renamedFrom;
    orphanedDir = reconciled.orphanedDir;
    setupOk = true;
  } catch (err) {
    setupError = err;
  } finally {
    // Signal the fig lane: on success the manifest entry now exists/reconciled
    // (so its markDone("fig") is safe); on failure it must skip this file.
    try {
      hooks.onBegun?.(setupOk ? { ok: true } : { ok: false });
    } catch {
      // A hook must never break the export.
    }
  }
  if (!setupOk) {
    // Cancellation during setup aborts the whole export (consistent with steps);
    // disk-full during ensureDir/beginFile is fatal too (rethrown as CliError 2).
    rethrowIfFatal(setupError);
    const message =
      setupError instanceof Error ? setupError.message : String(setupError);
    errors.push({ step: "meta", message: `file setup failed: ${message}` });
    ctx.report.step(file, "meta", "failed", `file setup failed: ${message}`);
    return {
      key: file.key,
      name: file.name,
      relDir: file.relDir,
      durationMs: Date.now() - start,
      artifacts,
      errors,
    };
  }
  if (renamedFrom !== undefined) {
    ctx.report.warn(
      `${file.name}: moved existing output ${renamedFrom} → ${file.dir}`,
    );
  }
  if (orphanedDir !== undefined) {
    ctx.report.warn(
      `${file.name}: orphaned directory at ${orphanedDir} (new directory ${file.dir} already exists)`,
    );
  }

  for (const step of buildRegistry(ctx)) {
    if (!step.enabled) continue;

    // Honour cancellation between steps even if a step performs no signal-aware
    // I/O (e.g. a future cached step), so an abort reliably halts further work.
    throwIfAborted(ctx.signal);

    // Fresh check (skipped under --force).
    if (!ctx.opts.force && (await ctx.manifest.isFresh(file, step.kind))) {
      artifacts[step.kind] = "fresh";
      ctx.report.step(file, step.kind, "fresh");
      continue;
    }

    ctx.report.step(file, step.kind, "running");
    try {
      const outcome = await step.run(ctx, file);
      if (outcome.kind === "skipped") {
        await ctx.manifest.markSkipped(file.key, step.kind, outcome.reason);
        artifacts[step.kind] = "skipped";
        ctx.report.step(file, step.kind, "skipped", outcome.reason);
      } else {
        await ctx.manifest.markDone(file.key, step.kind, {
          ...(outcome.bytes !== undefined ? { bytes: outcome.bytes } : {}),
          ...(outcome.count !== undefined ? { count: outcome.count } : {}),
          ...(outcome.pages !== undefined ? { pages: outcome.pages } : {}),
          ...(outcome.skippedFrames !== undefined
            ? { skippedFrames: outcome.skippedFrames }
            : {}),
          ...(outcome.path !== undefined ? { path: outcome.path } : {}),
          ...(outcome.note !== undefined ? { note: outcome.note } : {}),
          ...(outcome.skippedAssets !== undefined
            ? { skippedAssets: outcome.skippedAssets }
            : {}),
        });
        artifacts[step.kind] = "done";
        // Frames that failed to render are a soft warning, not a step failure —
        // the artifact is still "done" (the step already warned with names).
        if (outcome.skippedFrames !== undefined && outcome.skippedFrames > 0) {
          ctx.report.step(
            file,
            step.kind,
            "done",
            `${outcome.skippedFrames} frame(s) skipped`,
          );
        } else {
          ctx.report.step(file, step.kind, "done");
        }
      }
    } catch (err) {
      // Cancellation aborts the whole export; disk-full (ENOSPC/EDQUOT) is fatal
      // too — both rethrow and are NEVER recorded as a per-step failure.
      rethrowIfFatal(err);
      const message = err instanceof Error ? err.message : String(err);
      errors.push({ step: step.kind, message });
      artifacts[step.kind] = "failed";
      ctx.report.step(file, step.kind, "failed", message);
      // No manifest entry written → a resume retries this step.
    }
  }

  return {
    key: file.key,
    name: file.name,
    relDir: file.relDir,
    durationMs: Date.now() - start,
    artifacts,
    errors,
  };
}
