/**
 * Drive the whole export: sweep crash residue, run files concurrently under a
 * limit, collect results in PLAN order, and append an error log.
 *
 * Concurrency: `p-limit(concurrency)` over the plan. Each file runs `exportFile`
 * independently; the per-request rate limiter (inside the API client) is the
 * real throttle — file concurrency just bounds how many files are in flight.
 *
 * Cancellation: in-flight files are allowed to settle (so their temp files are
 * cleaned up by the steps), THEN — if the signal aborted — a CancelledError is
 * thrown. Otherwise results are returned in plan order; any non-step rejection
 * (a bug, or cancellation surfacing through a step) is rethrown.
 */

import { appendFile } from "node:fs/promises";
import path from "node:path";
import pLimit from "p-limit";
import type { ExportContext, FileResult, PlannedFile } from "../types.js";
import { CancelledError, isAbortError } from "../util/errors.js";
import { redactor } from "../util/log.js";
import { exportFile } from "./export-file.js";
import { sweepPartFiles } from "./manifest.js";

const ERROR_LOG_NAME = "errors.log";

export async function runExport(
  plan: PlannedFile[],
  ctx: ExportContext,
): Promise<FileResult[]> {
  // Remove leftover .part-* temp files from a prior interrupted run.
  const swept = await sweepPartFiles(ctx.opts.out);
  if (swept > 0) {
    ctx.report.warn(`removed ${swept} leftover temp file(s) from a prior run`);
  }

  const limit = pLimit(ctx.opts.concurrency);
  const n = plan.length;

  // Preserve plan order: index each task and slot results back by index.
  const settled = await Promise.allSettled(
    plan.map((file, i) =>
      limit(() => {
        ctx.report.fileStart(file, i, n);
        return exportFile(ctx, file);
      }),
    ),
  );

  // If the run was cancelled, surface it once all in-flight work has settled.
  if (ctx.signal?.aborted) {
    throw new CancelledError();
  }

  const results: FileResult[] = [];
  for (const outcome of settled) {
    if (outcome.status === "fulfilled") {
      results.push(outcome.value);
    } else {
      // exportFile only rejects on cancellation (step failures are captured in
      // FileResult.errors). If we get here without signal.aborted, it's either a
      // late cancellation or a genuine bug — rethrow either way.
      const reason = outcome.reason;
      if (isAbortError(reason) || reason instanceof CancelledError) {
        throw reason instanceof CancelledError ? reason : new CancelledError();
      }
      throw reason;
    }
  }

  await appendErrorLog(ctx.opts.out, results);
  return results;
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
