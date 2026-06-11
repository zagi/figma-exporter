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

import { runDocumentStep } from "../steps/document.js";
import { runMetaStep } from "../steps/meta.js";
import { runThumbnailStep } from "../steps/thumbnail.js";
import type {
  ArtifactKind,
  ArtifactState,
  ExportContext,
  FileResult,
  PlannedFile,
} from "../types.js";
import { CancelledError, isAbortError } from "../util/errors.js";
import { ensureDir } from "../util/fs.js";

/** Outcome a step hands back: produced (with metrics) or intentionally skipped. */
type StepOutcome =
  | { kind: "done"; bytes?: number; count?: number; pages?: number }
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
  // pdf / assets / fig are appended here in phases 7-8-9.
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
    // pdf / assets / fig steps are appended here in phases 7-8-9.
  ];
}

export async function exportFile(
  ctx: ExportContext,
  file: PlannedFile,
): Promise<FileResult> {
  const start = Date.now();
  const artifacts: Partial<Record<ArtifactKind, ArtifactState>> = {};
  const errors: FileResult["errors"] = [];

  // If the run was already cancelled before this (possibly queued) file got its
  // turn, bail before touching the filesystem or manifest.
  throwIfAborted(ctx.signal);

  await ensureDir(file.dir);
  const { renamedFrom, orphanedDir } = await ctx.manifest.beginFile(file);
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
        });
        artifacts[step.kind] = "done";
        ctx.report.step(file, step.kind, "done");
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
