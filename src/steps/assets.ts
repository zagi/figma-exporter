/**
 * `assets` step: download every image-fill bitmap for a Figma file.
 *
 * Figma stores image fills by opaque hash-like ref keys. The `/v1/files/:key/images`
 * endpoint returns a map of ref → CDN URL. This step downloads every URL, sniffs
 * the format from content-type or magic bytes, and renames the file to
 * `{ref}{ext}` inside `assets/images/`.
 *
 * Empty fills map → no assets dir created, artifact still done with count 0.
 * Per-ref failures are tolerated (skippedAssets++ + warn) unless ALL refs fail,
 * in which case the empty dirs are removed and the step returns `{ skipped }`.
 *
 * Concurrency: `cdnPool` (p-limit 4) is process-global — shared across all
 * concurrent files — so at most 4 CDN fetches run in parallel plan-wide (S3
 * pool 4). Cancellation: the abort signal is threaded through each download;
 * p-limit tasks also check it before starting via rethrowIfCancelled.
 */

import { open, rename, rmdir } from "node:fs/promises";
import path from "node:path";
import pLimit from "p-limit";
import type { ExportContext, PlannedFile } from "../types.js";
import { downloadToFile } from "../util/download.js";
import { CancelledError, isAbortError } from "../util/errors.js";
import { ensureDir, partFilePath } from "../util/fs.js";

/**
 * Process-global CDN concurrency pool: at most 4 simultaneous downloads
 * across ALL concurrently exported files (mirrors the S3 pool 4 plan target).
 */
const cdnPool = pLimit(4);

/** Re-throw cancellation; never let it be swallowed into a per-ref skip. */
function rethrowIfCancelled(err: unknown): void {
  if (isAbortError(err) || err instanceof CancelledError) throw err;
}

/**
 * Sniff the image extension from content-type and/or magic bytes.
 *
 * Priority order:
 *  1. Content-Type header (image/png → .png, image/jpeg → .jpg,
 *     image/gif → .gif, image/webp → .webp).
 *  2. Magic bytes from the first 16 bytes of the written file:
 *     - \x89PNG (bytes 0-3) → .png
 *     - FF D8 (bytes 0-1)   → .jpg
 *     - "GIF8" (bytes 0-3)  → .gif
 *     - "RIFF" (0-3) + "WEBP" (8-11) → .webp
 *  3. Fallback: .bin (unknown format).
 *
 * PURE — no I/O.
 */
export function sniffImageExt(opts: {
  contentType?: string | null;
  firstBytes: Uint8Array;
}): ".png" | ".jpg" | ".gif" | ".webp" | ".bin" {
  // 1. Content-Type takes priority.
  if (opts.contentType) {
    const ct = opts.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (ct === "image/png") return ".png";
    if (ct === "image/jpeg") return ".jpg";
    if (ct === "image/gif") return ".gif";
    if (ct === "image/webp") return ".webp";
  }

  // 2. Magic bytes.
  const b = opts.firstBytes;

  // PNG: \x89 P N G
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return ".png";
  }

  // JPEG: FF D8
  if (b[0] === 0xff && b[1] === 0xd8) {
    return ".jpg";
  }

  // GIF: "GIF8"
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) {
    return ".gif";
  }

  // WEBP: "RIFF" at 0 + "WEBP" at 8
  if (
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  ) {
    return ".webp";
  }

  return ".bin";
}

/**
 * Read the first `count` bytes from a file at `filePath`. Returns a Uint8Array
 * of at most `count` bytes (may be shorter if the file is smaller).
 */
async function readFirstBytes(
  filePath: string,
  count: number,
): Promise<Uint8Array> {
  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(count);
    const { bytesRead } = await fh.read(buf, 0, count, 0);
    return new Uint8Array(buf.buffer, 0, bytesRead);
  } finally {
    await fh.close();
  }
}

export type AssetsResult =
  | { count: number; bytes: number; skippedAssets: number }
  | { skipped: string };

export async function runAssetsStep(
  ctx: ExportContext,
  file: PlannedFile,
): Promise<AssetsResult> {
  // 1. Fetch the image fills map.
  const fillsResponse = await ctx.api.getImageFills(file.key);
  const images = fillsResponse.meta?.images ?? {};
  const refs = Object.keys(images);

  // Empty fills map → success with count 0. No assets dir created.
  if (refs.length === 0) {
    return { count: 0, bytes: 0, skippedAssets: 0 };
  }

  // 2. Ensure output directory exists.
  const assetsDir = path.join(file.dir, "assets", "images");
  await ensureDir(assetsDir);

  // Sort refs lexicographically for determinism.
  refs.sort();

  let totalBytes = 0;
  let count = 0;
  let skippedAssets = 0;

  // 3. Download each ref with bounded concurrency (process-global pool).
  await Promise.all(
    refs.map((ref) =>
      cdnPool(async () => {
        // Check cancellation before starting this task.
        if (ctx.signal?.aborted) {
          throw ctx.signal.reason instanceof Error
            ? ctx.signal.reason
            : new CancelledError();
        }

        // Always encode refs via encodeURIComponent for filesystem safety and
        // to guarantee injectivity (e.g. "a/b" and "a%2Fb" map to distinct
        // filenames; hex-like refs that contain no special characters are
        // unchanged by encodeURIComponent).
        const safeRef = encodeURIComponent(ref);

        const finalBasePath = path.join(assetsDir, safeRef);
        const urlOrUndef = images[ref];
        if (!urlOrUndef) {
          skippedAssets += 1;
          ctx.report.warn(`asset ${ref}: no URL in fills response`);
          return;
        }
        // Narrowed to string for use in the attempt() closure below.
        const url: string = urlOrUndef;

        /**
         * Attempt one download. The download destination is a `.part-*` temp
         * path derived from `finalBasePath` — this makes crash residue
         * sweepable by sweepPartFiles (matches PART_SUFFIX_PATTERN). We read
         * the first bytes from that temp file, sniff the extension, then do a
         * single rename to the final `{safeRef}{ext}` name.
         *
         * Returns { bytes, ext } on success, or throws (cancellation re-raised,
         * other errors returned to the retry wrapper as a thrown value).
         */
        async function attempt(): Promise<{
          bytes: number;
          ext: string;
        }> {
          // partFilePath produces `{finalBasePath}.part-{pid}-{rand}`, which
          // matches PART_SUFFIX_PATTERN and is swept by sweepPartFiles.
          const tmpPath = partFilePath(finalBasePath);
          const { bytes, contentType } = await downloadToFile(url, tmpPath, {
            signal: ctx.signal,
          });

          // Read first 16 bytes from the temp file to sniff the image format.
          const firstBytes = await readFirstBytes(tmpPath, 16);
          const ext = sniffImageExt({ contentType, firstBytes });

          // Single rename: temp → final extension-bearing name (overwrites on rerun).
          const finalPath = path.join(assetsDir, `${safeRef}${ext}`);
          await rename(tmpPath, finalPath);

          return { bytes, ext };
        }

        try {
          let result: { bytes: number; ext: string } | undefined;
          try {
            result = await attempt();
          } catch (firstErr) {
            // Re-raise cancellation immediately — never retry it.
            rethrowIfCancelled(firstErr);
            // Retry ONCE on any other failure (mirrors thumbnail.ts bounded retry).
            result = await attempt();
          }

          totalBytes += result.bytes;
          count += 1;
        } catch (err) {
          rethrowIfCancelled(err);
          skippedAssets += 1;
          const reason = err instanceof Error ? err.message : String(err);
          ctx.report.warn(`asset ${ref}: ${reason}`);
        }
      }),
    ),
  );

  // 4. All refs failed → remove the empty husks we created (if any) and
  // return skipped. Use non-recursive rmdir so a non-empty directory (files
  // from a prior successful run) is silently left untouched — rmdir rejects
  // with ENOTEMPTY on non-empty dirs, which is exactly the guard we want.
  if (count === 0 && skippedAssets > 0) {
    try {
      await rmdir(assetsDir);
    } catch {
      // Non-empty (prior run content) or already gone — both are fine.
    }
    try {
      await rmdir(path.join(file.dir, "assets"));
    } catch {
      // Non-empty or already gone — both are fine.
    }
    return { skipped: "all asset downloads failed" };
  }

  return { count, bytes: totalBytes, skippedAssets };
}
