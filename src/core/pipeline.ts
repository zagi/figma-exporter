/**
 * Drive the whole export across TWO concurrent lanes, then merge.
 *
 *  - REST lane: the existing `p-limit(concurrency)` sweep of `exportFile` over
 *    the plan (meta/thumbnail/json/pdf/assets). It OWNS the per-file
 *    {@link FileResult} objects and runs at full concurrency.
 *  - FIG lane (only when `ctx.opts.fig`): a SINGLE serial worker walking the
 *    SAME plan order, driving the browser downloader one file at a time. The
 *    browser must never gate the REST work, so the two lanes run concurrently
 *    under `Promise.all`.
 *
 * Why a separate lane (not a step): the .fig download is a serial, browser-bound
 * operation with a wholly different failure model (one shared session, fail-fast
 * on auth). Folding it into `exportFile`'s per-file registry would serialize the
 * REST artifacts behind the browser. Instead the fig lane keeps its OWN result
 * map keyed by file key and we merge fig outcomes into the REST-owned
 * FileResults after BOTH lanes settle — so the fig lane can never write a file's
 * result slot before the REST lane created it.
 *
 * Manifest safety: the fig lane records `markDone("fig")` only AFTER the REST
 * lane has run `beginFile` for that file (awaited via an `onBegun` barrier), so
 * a `beginFile` artifact-clear can never wipe a freshly-written fig entry. The
 * barrier ALWAYS releases (the REST lane fires `onBegun` in a finally with an
 * `{ ok }` outcome), so a REST-side setup failure — ensureDir/beginFile throwing
 * before the hook would otherwise fire — can never hang the fig lane: it sees
 * `{ ok: false }`, records that file's fig as "failed", and continues.
 *
 * Cancellation: either lane observing the aborted signal stops promptly; the fig
 * lane passes `ctx.signal` into the downloader so an in-flight browser wait is
 * torn down on abort. Once both lanes settle we surface a single CancelledError.
 * The downloader (if it was ever instantiated) is always closed in a finally.
 */

import { appendFile, unlink } from "node:fs/promises";
import path from "node:path";
import pLimit from "p-limit";
import { FigAuthError } from "../fig/downloader.js";
import { runFigStep } from "../steps/fig.js";
import type {
  ArtifactState,
  ExportContext,
  FileResult,
  PlannedFile,
} from "../types.js";
import { CancelledError, isAbortError } from "../util/errors.js";
import { redactor } from "../util/log.js";
import type { BegunOutcome } from "./export-file.js";
import { exportFile } from "./export-file.js";
import { sweepPartFiles } from "./manifest.js";

const ERROR_LOG_NAME = "errors.log";

/** The fig outcome the fig lane records per file, merged into the FileResult later. */
interface FigOutcome {
  state: ArtifactState;
  /** Populated on "failed" so the merge can push it into FileResult.errors. */
  errorMessage?: string;
}

/** Re-throw cancellation; classify everything else as recoverable. */
function isCancellation(err: unknown): boolean {
  return isAbortError(err) || err instanceof CancelledError;
}

/** Throw the run's abort reason (or a CancelledError) iff the signal aborted. */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new CancelledError();
}

/** A minimal deferred barrier: resolve(v) releases anyone awaiting promise. */
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

export async function runExport(
  plan: PlannedFile[],
  ctx: ExportContext,
): Promise<FileResult[]> {
  // Truncate errors.log at run start so failures from a previous run that have
  // since been fixed do not linger. A fresh run with zero errors produces no
  // file at all (appendErrorLog is a no-op when there are no errors).
  try {
    await unlink(path.join(ctx.opts.out, ERROR_LOG_NAME));
  } catch {
    // File absent is expected; any other error is benign — we'll overwrite anyway.
  }

  // Remove leftover .part-* temp files from a prior interrupted run.
  const swept = await sweepPartFiles(ctx.opts.out);
  if (swept > 0) {
    ctx.report.warn(`removed ${swept} leftover temp file(s) from a prior run`);
  }

  const n = plan.length;

  // Per-file "beginFile has run" barriers, so the fig lane can wait for the REST
  // lane to reconcile a file's manifest entry before it records the fig artifact.
  // The resolved BegunOutcome tells the fig lane whether the REST lane's setup
  // (ensureDir + beginFile) actually succeeded — a `{ ok: false }` means it must
  // not attempt a download for that file.
  const begun = new Map<string, ReturnType<typeof deferred<BegunOutcome>>>();
  for (const file of plan) begun.set(file.key, deferred<BegunOutcome>());

  // On abort, release EVERY pending barrier so the fig lane never hangs waiting
  // on a file the (also-cancelled) REST lane skipped before calling beginFile.
  // We resolve with { ok: false }; the fig lane re-checks the signal right after
  // the await and throws before it ever inspects the outcome.
  if (ctx.signal) {
    const releaseAll = () => {
      for (const d of begun.values()) d.resolve({ ok: false });
    };
    if (ctx.signal.aborted) releaseAll();
    else ctx.signal.addEventListener("abort", releaseAll, { once: true });
  }

  // The fig lane's own results, keyed by file key (merged after both lanes).
  const figResults = new Map<string, FigOutcome>();

  // Track whether the downloader was ever instantiated, so we only close it if so.
  let figInstantiated = false;
  const figFactory = ctx.fig;
  const figCtx: ExportContext = figFactory
    ? {
        ...ctx,
        fig: async () => {
          figInstantiated = true;
          return figFactory();
        },
      }
    : ctx;

  try {
    // --- REST lane -----------------------------------------------------------
    const limit = pLimit(ctx.opts.concurrency);
    const restLane = Promise.allSettled(
      plan.map((file, i) =>
        limit(() => {
          ctx.report.fileStart(file, i, n);
          return exportFile(ctx, file, {
            onBegun: (outcome) => begun.get(file.key)?.resolve(outcome),
          });
        }),
      ),
    );

    // --- FIG lane (serial; only when enabled) --------------------------------
    const figLane: Promise<void> = ctx.opts.fig
      ? runFigLane(figCtx, plan, begun, figResults)
      : Promise.resolve();

    // allSettled BOTH so a lane's cancellation rejection doesn't escape before
    // the other lane finishes draining its in-flight work (temp-file cleanup).
    const [restSettled, figSettled] = await Promise.all([
      restLane,
      figLane.then(
        () => ({ status: "fulfilled" as const }),
        (reason: unknown) => ({ status: "rejected" as const, reason }),
      ),
    ]);

    // If the run was cancelled, surface it once all in-flight work has settled.
    if (ctx.signal?.aborted) {
      throw new CancelledError();
    }

    // A fig-lane rejection without an abort is a non-cancellation bug — rethrow.
    if (figSettled.status === "rejected") {
      const reason = figSettled.reason;
      if (isAbortError(reason) || reason instanceof CancelledError) {
        throw reason instanceof CancelledError ? reason : new CancelledError();
      }
      throw reason;
    }

    const results: FileResult[] = [];
    for (const outcome of restSettled) {
      if (outcome.status === "fulfilled") {
        results.push(outcome.value);
      } else {
        // exportFile rejects on exactly two fatal classes: cancellation, and a
        // disk-full CliError(2) (phase 10 — ENOSPC/EDQUOT is not per-file
        // recoverable). Ordinary step failures are captured in FileResult.errors
        // and never reject. We waited for `restLane` (allSettled) before reaching
        // here, so every OTHER file's in-flight work has already drained. Re-throw
        // a cancellation as CancelledError; re-throw a disk-full CliError(2) (or
        // any genuine bug) unchanged so its exit code/message survives.
        const reason = outcome.reason;
        if (isAbortError(reason) || reason instanceof CancelledError) {
          throw reason instanceof CancelledError
            ? reason
            : new CancelledError();
        }
        throw reason;
      }
    }

    // Merge the fig lane's outcomes into the REST-owned FileResults.
    for (const r of results) {
      const fig = figResults.get(r.key);
      if (!fig) continue;
      r.artifacts.fig = fig.state;
      if (fig.state === "failed" && fig.errorMessage !== undefined) {
        r.errors.push({ step: "fig", message: fig.errorMessage });
      }
    }

    await appendErrorLog(ctx.opts.out, results);
    return results;
  } finally {
    // Close the browser downloader if it was ever opened (best-effort).
    if (figInstantiated && figFactory) {
      try {
        const downloader = await figFactory();
        await downloader.close();
      } catch {
        // Closing must never mask the real outcome.
      }
    }
  }
}

/**
 * The serial fig worker. Walks the plan in order; per file it waits for the REST
 * lane to begin that file, honours the manifest freshness gate, downloads the
 * `.fig`, and records the outcome in `figResults`. A {@link FigAuthError}
 * fails-fast: this file AND every remaining file are recorded as "failed" with
 * the run-login guidance, and the lane stops (no mid-run re-login).
 *
 * Cancellation propagates by re-throwing, which rejects the fig lane and (via
 * Promise.all) the whole run — consistent with the REST lane.
 */
async function runFigLane(
  ctx: ExportContext,
  plan: PlannedFile[],
  begun: Map<string, ReturnType<typeof deferred<BegunOutcome>>>,
  figResults: Map<string, FigOutcome>,
): Promise<void> {
  const loginGuidance =
    "browser session missing/expired — run `figma-exporter login --browser`; remaining .fig downloads skipped";

  for (let i = 0; i < plan.length; i++) {
    const file = plan[i];
    if (file === undefined) continue;

    // Cooperative cancellation between files.
    throwIfAborted(ctx.signal);

    // Wait for the REST lane to reconcile this file's manifest entry first.
    // (On abort this barrier is force-released, so re-check right after.)
    const outcome = await begun.get(file.key)?.promise;
    throwIfAborted(ctx.signal);

    // If the REST lane's setup FAILED for this file (ensureDir/beginFile threw),
    // there's no reconciled manifest entry or output dir — record the fig
    // artifact as failed and move on without ever calling the downloader.
    if (outcome?.ok === false) {
      const message = "file setup failed — see REST errors";
      figResults.set(file.key, { state: "failed", errorMessage: message });
      ctx.report.step(file, "fig", "failed", message);
      continue;
    }

    // Manifest freshness gate (skipped under --force).
    if (!ctx.opts.force && (await ctx.manifest.isFresh(file, "fig"))) {
      figResults.set(file.key, { state: "fresh" });
      ctx.report.step(file, "fig", "fresh");
      continue;
    }

    ctx.report.step(file, "fig", "running");
    try {
      const { bytes, path: relPath } = await runFigStep(ctx, file);
      await ctx.manifest.markDone(file.key, "fig", { bytes, path: relPath });
      figResults.set(file.key, { state: "done" });
      ctx.report.step(file, "fig", "done");
    } catch (err) {
      // Cancellation aborts the whole run — never recorded as a step failure.
      if (isCancellation(err)) throw err;

      if (err instanceof FigAuthError) {
        // Fail-fast: this file and ALL remaining files' fig artifacts.
        ctx.report.warn(loginGuidance);
        for (let j = i; j < plan.length; j++) {
          const rem = plan[j];
          if (rem === undefined) continue;
          // Don't overwrite an already-recorded outcome (e.g. a prior "fresh").
          if (figResults.has(rem.key)) continue;
          figResults.set(rem.key, {
            state: "failed",
            errorMessage: loginGuidance,
          });
          ctx.report.step(rem, "fig", "failed", loginGuidance);
        }
        return; // stop the lane
      }

      const message = err instanceof Error ? err.message : String(err);
      figResults.set(file.key, { state: "failed", errorMessage: message });
      ctx.report.step(file, "fig", "failed", message);
      // No manifest entry → a resume retries this file's fig.
    }
  }
}

/**
 * Append one tab-separated line per file-step error to `<out>/errors.log`
 * (created if absent). Messages are redacted so a signed CDN URL or token can
 * never leak into the log. No-op when there are no errors.
 */
export async function appendErrorLog(
  outRoot: string,
  results: FileResult[],
): Promise<void> {
  const lines: string[] = [];
  const now = new Date().toISOString();
  for (const r of results) {
    for (const e of r.errors) {
      const message = redactor.redact(e.message).replace(/[\t\n\r]+/g, " ");
      lines.push(`${now}\t${r.key}\t${r.name}\t${e.step}\t${message}`);
    }
  }
  if (lines.length === 0) return;
  await appendFile(
    path.join(outRoot, ERROR_LOG_NAME),
    `${lines.join("\n")}\n`,
    "utf8",
  );
}
