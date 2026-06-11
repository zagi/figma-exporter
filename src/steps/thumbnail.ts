/**
 * `thumbnail` step: download the file's thumbnail PNG to `thumbnail.png`.
 *
 * Thumbnail URLs are best-effort and fragile — they come from a (possibly
 * stale) project listing and point at a CDN whose signed URLs expire. This step
 * therefore NEVER throws except for cancellation; every other failure resolves
 * to `{ skipped: <reason> }` so a missing thumbnail can't fail a whole file.
 *
 * Resolution order for the URL:
 *  1. `file.thumbnailUrl` from discovery (the listing/meta value).
 *  2. If that is null/undefined, the RENDER fallback: shallow-fetch the file,
 *     take the first CANVAS (page) child, and render it to a 0.5× PNG.
 *
 * Download recovery: a 403/404 from the CDN usually means the listing URL
 * expired. We refetch a fresh `thumbnail_url` via `getFileMeta`, retry once,
 * then fall back to the render path, then finally skip.
 */

import type { ExportContext, PlannedFile } from "../types.js";
import { downloadToFile } from "../util/download.js";
import { ApiError, CancelledError, isAbortError } from "../util/errors.js";

export type ThumbnailResult = { bytes: number } | { skipped: string };

/** Re-throw cancellation so it can never be swallowed into a skip. */
function rethrowIfCancelled(err: unknown): void {
  if (isAbortError(err) || err instanceof CancelledError) throw err;
}

/** True for a CDN status that suggests the signed URL expired / is gone. */
function isExpiredUrlStatus(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 403 || err.status === 404);
}

/**
 * Render the first page of `key` to a 0.5× PNG and return its URL, or null when
 * the file has no renderable CANVAS child (or the render produced nothing).
 */
async function renderFirstPageUrl(
  ctx: ExportContext,
  key: string,
): Promise<string | null> {
  const shallow = await ctx.api.getFileShallow(key);
  const firstCanvas = shallow.document.children.find(
    (c) => c.type === "CANVAS",
  );
  if (!firstCanvas) return null;
  const map = await ctx.api.renderImages(key, [firstCanvas.id], {
    format: "png",
    scale: 0.5,
  });
  return map[firstCanvas.id] ?? null;
}

export async function runThumbnailStep(
  ctx: ExportContext,
  file: PlannedFile,
): Promise<ThumbnailResult> {
  const dest = `${file.dir}/thumbnail.png`;

  /** Attempt a download; map an expired-URL status to a sentinel for the caller. */
  async function tryDownload(
    url: string,
  ): Promise<{ bytes: number } | "expired" | "failed"> {
    try {
      const { bytes } = await downloadToFile(url, dest, {
        signal: ctx.signal,
      });
      return { bytes };
    } catch (err) {
      rethrowIfCancelled(err);
      if (isExpiredUrlStatus(err)) return "expired";
      return "failed";
    }
  }

  try {
    // 1. Listing/meta URL.
    const listingUrl = file.thumbnailUrl;
    if (listingUrl) {
      const r = await tryDownload(listingUrl);
      if (typeof r === "object") return r;
      if (r === "expired") {
        // 1a. Refetch a fresh URL via meta and retry once.
        let freshUrl: string | null = null;
        try {
          const meta = await ctx.api.getFileMeta(file.key);
          freshUrl = meta.file.thumbnail_url ?? null;
        } catch (err) {
          rethrowIfCancelled(err);
          freshUrl = null;
        }
        if (freshUrl && freshUrl !== listingUrl) {
          const r2 = await tryDownload(freshUrl);
          if (typeof r2 === "object") return r2;
        }
      }
      // Either a non-expiry failure or the refresh also failed → fall through
      // to the render fallback below.
    }

    // 2. Render fallback (also the path when there was no listing URL).
    let renderUrl: string | null;
    try {
      renderUrl = await renderFirstPageUrl(ctx, file.key);
    } catch (err) {
      rethrowIfCancelled(err);
      renderUrl = null;
    }
    if (!renderUrl) {
      return { skipped: "no renderable content" };
    }
    const r3 = await tryDownload(renderUrl);
    if (typeof r3 === "object") return r3;

    return { skipped: "thumbnail download failed" };
  } catch (err) {
    // Only cancellation reaches here (rethrowIfCancelled); re-raise it.
    rethrowIfCancelled(err);
    // Defensive: any other unexpected throw becomes a skip rather than failing
    // the file (the step contract is "never throw except cancellation").
    return { skipped: `thumbnail error: ${(err as Error).message}` };
  }
}
