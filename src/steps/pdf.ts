/**
 * `pdf` step: one merged PDF per Figma file.
 *
 * Each top-level frame (across all pages, in page → frame document order)
 * renders to one PDF page; the parts are merged into a single
 * `{sanitized name}.pdf`. A page with no renderable top-level children
 * contributes a single canvas-fallback render (the whole page) so an
 * all-loose-layers page still produces a page rather than vanishing.
 *
 * Pipeline:
 *  1. Shallow-fetch the file (`?depth=2`) and walk the page tree
 *     (`extractRenderables`, pure) into an ordered list of render targets.
 *  2. Render every target id to PDF in ONE `renderImages(..., {format:"pdf"})`
 *     call (the client handles chunking + poison-id bisect). Targets whose URL
 *     comes back null are counted as skipped frames (a render the API refused).
 *  3. Download each surviving part — IN TARGET ORDER — to `pdf-parts/`.
 *  4. If the parts' total size exceeds the merge cap, KEEP them on disk
 *     unmerged (avoids buffering an enormous merge) and report it.
 *  5. Otherwise merge incrementally with pdf-lib (load → copy pages → release),
 *     skipping any corrupt part, then atomically write the final PDF and remove
 *     `pdf-parts/`.
 *
 * Cancellation: the API calls and downloads already honour `ctx.signal`; we also
 * check the signal between parts so an abort halts promptly without a partial
 * merge being written.
 */

import { readFile, rm, stat } from "node:fs/promises";
import { PDFDocument } from "pdf-lib";
import type { GetFileResponse } from "../api/types.js";
import type { ExportContext, PlannedFile } from "../types.js";
import { downloadToFile } from "../util/download.js";
import { CancelledError, isAbortError } from "../util/errors.js";
import { atomicWriteFile, ensureDir, sanitizeName } from "../util/fs.js";

/**
 * Default merge cap: 400 MB of summed part bytes.
 *
 * Memory math: pdf-lib holds the DECODED object graph of every loaded part
 * (~2-3× the raw part bytes) PLUS the full output Uint8Array in memory at
 * save() time.  The "summed parts" total is therefore only a PROXY for the
 * actual heap impact — the real peak is 3-4× higher.  400 MB is deliberately
 * conservative so a typical run stays well under 1.5 GB RSS even with 3×
 * overhead.  Users exporting very large files can raise it with
 * --pdf-merge-cap <mb>.
 */
const DEFAULT_MAX_MERGE_BYTES = 400_000_000;

/** Top-level node types that each become their own PDF page (a frame). */
const RENDERABLE_TYPES: ReadonlySet<string> = new Set([
  "FRAME",
  "COMPONENT",
  "COMPONENT_SET",
  "SECTION",
]);

/** One node to render: a top-level frame, or a whole page (canvas fallback). */
export interface RenderTarget {
  pageId: string;
  pageName: string;
  nodeId: string;
  nodeName: string;
  /** True when this target IS the page itself (the page had no frames). */
  canvasFallback: boolean;
}

export interface Renderables {
  targets: RenderTarget[];
  /** Number of CANVAS pages walked (document order). */
  pages: number;
}

export type PdfResult =
  | {
      bytes: number;
      pages: number;
      skippedFrames: number;
      merged: boolean;
      /** Only present when merged:false — user-facing note naming the flag. */
      capNote?: string;
    }
  | { skipped: string };

/**
 * Walk a shallow (depth-2) file document into an ordered list of render
 * targets. PURE — no I/O, deterministic in document order.
 *
 * Per CANVAS page (in `doc.document.children` order):
 *  - Each top-level child whose `type` is FRAME / COMPONENT / COMPONENT_SET /
 *    SECTION and which is not `visible: false` becomes one target, order
 *    preserved.
 *  - A page with zero such children yields a single canvas-fallback target
 *    whose `nodeId` is the page's own id.
 */
export function extractRenderables(doc: GetFileResponse): Renderables {
  const targets: RenderTarget[] = [];
  let pages = 0;

  for (const page of doc.document.children) {
    // `children` is CanvasNode[]; only CANVAS nodes appear, but guard anyway.
    if (page.type !== "CANVAS") continue;
    pages += 1;

    const frames = page.children.filter(
      (child) => RENDERABLE_TYPES.has(child.type) && child.visible !== false,
    );

    if (frames.length === 0) {
      // No renderable frames on this page → render the whole canvas as one page.
      targets.push({
        pageId: page.id,
        pageName: page.name,
        nodeId: page.id,
        nodeName: page.name,
        canvasFallback: true,
      });
      continue;
    }

    for (const frame of frames) {
      targets.push({
        pageId: page.id,
        pageName: page.name,
        nodeId: frame.id,
        nodeName: frame.name,
        canvasFallback: false,
      });
    }
  }

  return { targets, pages };
}

/** Re-throw cancellation; never let it be swallowed into a skip/partial merge. */
function rethrowIfCancelled(err: unknown): void {
  if (isAbortError(err) || err instanceof CancelledError) throw err;
}

/** Throw the run's abort reason (or a CancelledError) iff the signal aborted. */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new CancelledError();
}

/** Make a node id safe for a filename segment (the API ids contain `:`). */
function safeId(nodeId: string): string {
  return sanitizeName(nodeId);
}

/** Left-pad an index so part filenames sort lexicographically in target order. */
function padIndex(index: number, total: number): string {
  const width = String(Math.max(0, total - 1)).length;
  return String(index).padStart(width, "0");
}

/**
 * Compose a one-line warning naming up to 5 skipped frames plus a "+n more"
 * suffix, e.g. `pdf: 3 frame(s) did not render: Hero, Footer, Empty +1 more`.
 */
function skippedFramesWarning(names: string[]): string {
  const shown = names.slice(0, 5);
  const extra = names.length - shown.length;
  const suffix = extra > 0 ? ` +${extra} more` : "";
  return `pdf: ${names.length} frame(s) did not render: ${shown.join(
    ", ",
  )}${suffix}`;
}

export async function runPdfStep(
  ctx: ExportContext,
  file: PlannedFile,
  opts: { maxMergeBytes?: number } = {},
): Promise<PdfResult> {
  const maxMergeBytes = opts.maxMergeBytes ?? DEFAULT_MAX_MERGE_BYTES;

  // 1. Shallow tree → ordered render targets.
  const shallow = await ctx.api.getFileShallow(file.key);
  const { targets } = extractRenderables(shallow);
  if (targets.length === 0) {
    return { skipped: "no renderable content" };
  }

  // 2. Render every target to a PDF URL in one call (client chunks/bisects).
  const ids = targets.map((t) => t.nodeId);
  const urlMap = await ctx.api.renderImages(file.key, ids, { format: "pdf" });

  // Partition targets into "has a URL" (downloadable, in order) and skipped.
  const renderable: Array<{ target: RenderTarget; url: string }> = [];
  const skippedNames: string[] = [];
  for (const target of targets) {
    const url = urlMap[target.nodeId];
    if (url) {
      renderable.push({ target, url });
    } else {
      // A null/missing render URL — including a canvas-fallback page the API
      // refused — counts as a skipped frame.
      skippedNames.push(target.nodeName);
    }
  }
  let skippedFrames = skippedNames.length;
  if (skippedNames.length > 0) {
    ctx.report.warn(skippedFramesWarning(skippedNames));
  }

  const partsDir = `${file.dir}/pdf-parts`;

  // Everything rendered to null → nothing to merge.
  if (renderable.length === 0) {
    return { skipped: "no renderable content (all renders failed)" };
  }

  // 3. Download each part IN TARGET ORDER into pdf-parts/.
  await ensureDir(partsDir);
  const partFiles: string[] = [];
  for (let i = 0; i < renderable.length; i++) {
    throwIfAborted(ctx.signal);
    const entry = renderable[i];
    if (entry === undefined) continue;
    const partPath = `${partsDir}/${padIndex(i, renderable.length)}-${safeId(
      entry.target.nodeId,
    )}.pdf`;
    try {
      await downloadToFile(entry.url, partPath, { signal: ctx.signal });
      partFiles.push(partPath);
    } catch (err) {
      rethrowIfCancelled(err);
      // A CDN failure for one part costs one page, not the whole render budget.
      skippedFrames += 1;
      ctx.report.warn(
        `pdf: download failed for "${entry.target.nodeName}", skipped: ${String(err instanceof Error ? err.message : err)}`,
      );
    }
  }

  // 4. Merge-cap check: if the parts are huge, keep them unmerged on disk.
  const sizes = await Promise.all(partFiles.map((p) => fileSize(p)));
  const totalBytes = sizes.reduce((a, b) => a + b, 0);
  if (totalBytes > maxMergeBytes) {
    const mb = Math.round(maxMergeBytes / 1_000_000);
    // Surface the flag name so the user knows how to raise the cap.
    // Known follow-up: a resume of this kept-unmerged state would re-render
    // the parts (the manifest records no `path`, so isFresh returns false).
    // Full resume-of-unmerged support is tracked for a later phase.
    return {
      bytes: totalBytes,
      pages: partFiles.length,
      skippedFrames,
      merged: false,
      capNote: `parts kept unmerged (exceeds ${mb}MB merge cap — raise with --pdf-merge-cap)`,
    };
  }

  // Track whether this run wrote a merged output file so we never delete a
  // PDF that was produced by a PRIOR run (only clean up our own output on
  // failure).
  const dest = `${file.dir}/${sanitizeName(file.name)}.pdf`;
  let wroteOutput = false;

  // 5. Incremental merge: load each part, copy its pages, release the source.
  const out = await PDFDocument.create();
  let mergedPages = 0;
  for (const partPath of partFiles) {
    throwIfAborted(ctx.signal);
    let bytes: Buffer;
    try {
      bytes = await readFile(partPath);
    } catch (err) {
      rethrowIfCancelled(err);
      // Should not happen (we just wrote it), but treat a vanished part as a
      // skipped frame rather than failing the whole file.
      skippedFrames += 1;
      ctx.report.warn(`pdf: part unreadable, skipped: ${partPath}`);
      continue;
    }
    try {
      // load + page enumeration + copy all share one guard: a corrupt part may
      // parse far enough to load() yet throw when its (missing) page tree is
      // walked, so the whole copy is what must succeed for the part to count.
      const src = await PDFDocument.load(bytes, { ignoreEncryption: false });
      const copied = await out.copyPages(src, src.getPageIndices());
      for (const page of copied) {
        out.addPage(page);
        mergedPages += 1;
      }
    } catch (err) {
      rethrowIfCancelled(err);
      // Corrupt/unmergeable part: count it and keep merging the rest.
      skippedFrames += 1;
      ctx.report.warn(`pdf: corrupt part skipped: ${partPath}`);
    }
  }

  // No part survived the merge (all corrupt) → skip + clean up residue.
  // Only remove the output pdf if THIS run wrote it (never touch a prior
  // run's merged file — it may still be valid and the user can resume).
  if (mergedPages === 0) {
    await rm(partsDir, { recursive: true, force: true });
    if (wroteOutput) {
      await safeRemove(dest);
    }
    return { skipped: "no renderable content (all renders failed)" };
  }

  // 6. Save the merged PDF atomically, then drop the parts directory.
  throwIfAborted(ctx.signal);
  const outBytes = await out.save();
  await atomicWriteFile(dest, outBytes);
  wroteOutput = true;
  await rm(partsDir, { recursive: true, force: true });

  return {
    bytes: outBytes.byteLength,
    pages: mergedPages,
    skippedFrames,
    merged: true,
  };
}

/** Stat a file and return its size in bytes (0 if it cannot be stat'd). */
async function fileSize(p: string): Promise<number> {
  try {
    const s = await stat(p);
    return s.size;
  } catch {
    return 0;
  }
}

/** Best-effort removal of a single file; never throws. */
async function safeRemove(p: string): Promise<void> {
  try {
    await rm(p, { force: true });
  } catch {
    // best-effort
  }
}
