/**
 * `json` step: stream the full file document to `document.json`.
 *
 * `getFileResponse` returns a headers-validated 200 Response with an unconsumed
 * body (the API client retries the headers phase but never touches the body).
 * We stream that body to disk via `downloadToFile`, which applies the inactivity
 * watchdog and Content-Length check.
 *
 * Because a mid-body failure (stall, truncation, Content-Length mismatch) can't
 * be retried by re-reading a spent Response, we retry the WHOLE
 * `getFileResponse` up to 3 total attempts, each with a fresh Response. The JSON
 * is never parsed — it can be huge, and the caller only needs the bytes on disk.
 */

import type { ExportContext, PlannedFile } from "../types.js";
import { downloadToFile } from "../util/download.js";
import { CancelledError, isAbortError } from "../util/errors.js";

// Retry-layering bound: these outer retries (≤3) cover BODY-phase failures;
// the api-client's own inner retries (≤4) cover header-phase failures. The
// worst-case product is 3 × 4 = 12 total fetches, which is finite and bounded.
const MAX_ATTEMPTS = 3;

export async function runDocumentStep(
  ctx: ExportContext,
  file: PlannedFile,
): Promise<{ bytes: number }> {
  const dest = `${file.dir}/document.json`;
  let lastError: unknown;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    // Header-phase failures already exhausted the client's own retries, so a
    // throw from getFileResponse is terminal (or cancellation) and propagates.
    const response = await ctx.api.getFileResponse(file.key);

    try {
      return await downloadToFile(response, dest, { signal: ctx.signal });
    } catch (err) {
      if (isAbortError(err) || err instanceof CancelledError) throw err;
      // Stream/mid-body failure: retry with a fresh Response if budget remains.
      lastError = err;
      if (attempt < MAX_ATTEMPTS - 1) continue;
      throw err;
    }
  }

  // Unreachable: the loop either returns or throws on its last iteration.
  throw lastError ?? new Error("document step failed");
}
