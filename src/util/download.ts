/**
 * Stream a Response (or a URL fetched directly) to a file, atomically.
 *
 * Design:
 *  - A string `input` is fetched with a PLAIN `fetch` (no rate limiter): these
 *    are CDN URLs (S3/Cloudfront), not the Figma API, so the API token bucket
 *    must not gate them. A non-2xx status → retryable ApiError(status).
 *  - A `Response` `input` is used as-is (the API client already validated its
 *    headers and deliberately left the body unconsumed).
 *  - The body streams into a sibling `.part-<pid>-<rand>` temp file (same naming
 *    as the atomic-write helper, so a crash leaves a sweepable partial) and is
 *    renamed over the destination only on full success.
 *  - An INACTIVITY watchdog aborts the read if no chunk arrives within
 *    `inactivityMs`; that surfaces as a TimeoutError so the caller's retry logic
 *    (which treats timeouts as retryable) re-attempts.
 *  - A Content-Length mismatch (header present and ≠ bytes written) is treated
 *    as a truncated transfer → retryable ApiError.
 *  - On ANY failure the temp file is unlinked before rethrowing.
 */

import { createWriteStream } from "node:fs";
import { rename, unlink } from "node:fs/promises";
import { ApiError } from "./errors.js";
import { partFilePath } from "./fs.js";

/** Default per-chunk inactivity window before a stalled download is aborted. */
const DEFAULT_INACTIVITY_MS = 120_000;

export interface DownloadOptions {
  signal?: AbortSignal;
  /** Max gap between body chunks before aborting (default 120s). */
  inactivityMs?: number;
  /** Override `fetch` (tests). Only used when `input` is a URL string. */
  fetchImpl?: typeof fetch;
}

export interface DownloadResult {
  bytes: number;
  /** Content-Type header from the response (null if absent or Response-input had none). */
  contentType: string | null;
}

/** A stall detected by the inactivity watchdog. Surfaced as a TimeoutError. */
class InactivityError extends Error {
  constructor(ms: number) {
    super(`download stalled: no data for ${ms}ms`);
    this.name = "TimeoutError";
  }
}

/** Best-effort temp-file removal; never masks the original error. */
async function safeUnlink(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // best-effort cleanup
  }
}

/**
 * Download `input` to `destPath`. Resolves with the number of bytes written.
 *
 * Throws (after cleaning up the temp file):
 *  - `ApiError(status)` for a non-2xx response when `input` is a URL.
 *  - A `TimeoutError`-named error if the body stalls past `inactivityMs`.
 *  - A retryable `ApiError(0)` on a Content-Length mismatch / empty body.
 *  - The signal's abort reason if `signal` aborts (propagated, never swallowed).
 *  - Any underlying stream/network error.
 */
export async function downloadToFile(
  input: Response | string,
  destPath: string,
  opts: DownloadOptions = {},
): Promise<DownloadResult> {
  const inactivityMs = opts.inactivityMs ?? DEFAULT_INACTIVITY_MS;
  const callerSignal = opts.signal;
  const doFetch = opts.fetchImpl ?? fetch;

  if (callerSignal?.aborted) throw callerSignal.reason;

  let response: Response;
  if (typeof input === "string") {
    response = await doFetch(input, { signal: callerSignal });
    if (!response.ok) {
      // Cancel the error body so the socket is released promptly.
      try {
        await response.body?.cancel();
      } catch {
        // ignore
      }
      throw new ApiError(
        `download failed: ${response.status} for resource`,
        response.status,
      );
    }
  } else {
    response = input;
  }

  const contentType = response.headers.get("content-type");

  const contentLengthHeader = response.headers.get("content-length");
  const lengthHeaderValid =
    contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim());
  // undici (Node's built-in fetch) transparently decompresses gzip/br/deflate
  // bodies but leaves Content-Length reflecting the COMPRESSED size. Comparing
  // decompressed bytes to the compressed Content-Length always mismatches and
  // would falsely classify every gzipped response as truncated. We therefore
  // only honour Content-Length when the response carries no content-encoding (or
  // an explicit "identity"), i.e. when the bytes-on-wire equal the bytes written.
  const enc = response.headers.get("content-encoding");
  const parsed = lengthHeaderValid
    ? Number(contentLengthHeader?.trim())
    : undefined;
  const expectedBytes =
    lengthHeaderValid && (enc === null || enc.toLowerCase() === "identity")
      ? parsed
      : undefined;

  const body = response.body;
  if (!body) {
    // No body at all. Treat as a truncated transfer so the caller retries
    // rather than writing a 0-byte artifact.
    throw new ApiError("download failed: empty response body", 0);
  }

  const tmp = partFilePath(destPath);
  const reader = body.getReader();
  type ReadResult = Awaited<ReturnType<typeof reader.read>>;
  const out = createWriteStream(tmp);
  let bytes = 0;

  // Caller abort → cancel the reader so the in-flight read() rejects.
  // `reader.cancel(reason)` returns a promise that REJECTS (with the reason)
  // when the underlying source errors — and this is fire-and-forget, so the
  // `.catch` is mandatory: without it the abort reason surfaces as an unhandled
  // promise rejection (an orphaned AbortError/CancelledError), which crashes a
  // strict test run and logs noise in production. We are already tearing down,
  // so a cancel rejection carries nothing actionable.
  const onCallerAbort = (): void => {
    void reader.cancel(callerSignal?.reason).catch(() => {});
  };
  if (callerSignal) {
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }

  /**
   * Read the next chunk, racing against the inactivity watchdog. If the timer
   * fires first we cancel the reader (tears down the socket) and throw an
   * InactivityError; otherwise the timer is cleared and the chunk returned.
   */
  function readWithWatchdog(): Promise<ReadResult> {
    return new Promise<ReadResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        // Cancelling makes the pending read() settle; we reject explicitly
        // here so the stall is reported as a timeout regardless. The `.catch`
        // is mandatory — this cancel is fire-and-forget and its promise rejects
        // with the InactivityError reason, which would otherwise become an
        // unhandled rejection.
        void reader.cancel(new InactivityError(inactivityMs)).catch(() => {});
        reject(new InactivityError(inactivityMs));
      }, inactivityMs);

      reader.read().then(
        (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        (err: unknown) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }

  /** Resolve once the write stream has fully flushed and closed, or reject. */
  function closeStream(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      out.once("error", reject);
      out.end(() => resolve());
    });
  }

  /** Write one chunk, awaiting drain on backpressure. */
  function writeChunk(chunk: Uint8Array): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => reject(err);
      out.once("error", onError);
      const ok = out.write(chunk, (err) => {
        if (err) return; // surfaced via the 'error' listener
        if (ok) {
          out.removeListener("error", onError);
          resolve();
        }
      });
      if (!ok) {
        out.once("drain", () => {
          out.removeListener("error", onError);
          resolve();
        });
      }
    });
  }

  try {
    for (;;) {
      // A caller abort during an awaited write must still propagate.
      if (callerSignal?.aborted) throw callerSignal.reason;
      const result = await readWithWatchdog();
      if (result.done) break;
      const chunk = result.value;
      bytes += chunk.byteLength;
      await writeChunk(chunk);
    }

    await closeStream();

    if (expectedBytes !== undefined && bytes !== expectedBytes) {
      throw new ApiError(
        `download truncated: expected ${expectedBytes} bytes, got ${bytes}`,
        0,
      );
    }

    // Success: move the fully-written temp file over the destination.
    await rename(tmp, destPath);
    return { bytes, contentType };
  } catch (err) {
    // Tear down the stream so the fd is released before unlink.
    try {
      out.destroy();
    } catch {
      // ignore
    }
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
    await safeUnlink(tmp);
    throw err;
  } finally {
    if (callerSignal) callerSignal.removeEventListener("abort", onCallerAbort);
  }
}
