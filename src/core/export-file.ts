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
 *  - On error: cancellation re-throws (aborts the whole export); any other error
 *    is recorded in `FileResult.errors` with state "failed" and NO manifest
 *    entry is written, so a later resume retries it. Steps are independent — a
 *    meta failure must not block thumbnail or json.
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
import { CancelledError, isAbortError } from "../util/errors.js";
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

/** Optional lifecycle hooks for {@link exportFile} (used by the two-lane pipeline). */
export interface ExportFileHooks {
  /**
   * Fired exactly once, right after `beginFile` has reconciled this file's
   * manifest entry (directory rename done, stale artifacts cleared, identity
   * upserted). The fig lane awaits this so its own `markDone("fig")` can never
   * be wiped by the REST lane's `beginFile` artifact-clear. Errors are ignored.
   */
  onBegun?: () => void;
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

  await ensureDir(file.dir);
  const { renamedFrom, orphanedDir } = await ctx.manifest.beginFile(file);
  // Signal the fig lane that this file's manifest entry now exists/reconciled.
  try {
    hooks.onBegun?.();
  } catch {
    // A hook must never break the export.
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
      // Cancellation aborts the whole export — never recorded as a step failure.
      if (isCancellation(err)) throw err;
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
