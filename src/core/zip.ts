/**
 * Bundle a completed export directory into a single `.zip` — by an ALLOWLIST
 * derived from the manifest, never a blind directory glob.
 *
 * Why an allowlist (not "zip the whole folder"): the output root also holds
 * operational files that must NEVER ship inside a deliverable archive —
 * `manifest.json.corrupt-*` snapshots, leftover `.part-<pid>-<rand>` temp files
 * from an interrupted run, or anything a user happened to drop in the folder.
 * We therefore enumerate exactly the artifacts the manifest RECORDS for each
 * file, plus the two run-level files (`manifest.json`, `errors.log`), and add
 * only those. A recorded artifact that is missing on disk is a warning + skip,
 * not a failure.
 *
 * Defense in depth: every archive entry path is run through
 * {@link assertSafeZipEntry} before it is added, rejecting traversal (`..`),
 * absolute paths, backslashes, and drive letters — so even a corrupt manifest
 * `dir`/`path` field can't write outside the archive's logical tree.
 *
 * Atomicity: the archive streams to a sibling `.part-<pid>-<rand>` temp file and
 * is renamed over `destZip` only after the stream finalizes — so a crashed or
 * interrupted zip never leaves a truncated `.zip` in place (PART pattern, shared
 * with the rest of the tool's writers).
 */

import { createWriteStream } from "node:fs";
import { access, readdir, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
// archiver 8.x exposes the format CLASSES (no callable factory); construct the
// zip writer directly. ZipArchive is a stream.Transform with .file/.finalize.
import { ZipArchive } from "archiver";
import type { ManifestArtifactEntry, ManifestDoc } from "../types.js";
import { CliError } from "../util/errors.js";
import { partFilePath } from "../util/fs.js";

const MANIFEST_NAME = "manifest.json";
const ERROR_LOG_NAME = "errors.log";

/** One file to add to the archive: absolute source path → archive-relative name. */
interface ZipEntry {
  /** Absolute path on disk. */
  abs: string;
  /** POSIX-separated path INSIDE the archive (already guard-checked at build). */
  rel: string;
}

/**
 * Reject an archive-relative entry path that could escape the archive's logical
 * tree when extracted. Throws {@link CliError}(2) on:
 *  - a `..` path segment (traversal),
 *  - an absolute POSIX path (leading `/`),
 *  - a backslash (Windows separator — would be a literal char on POSIX but a
 *    separator on Windows, so we forbid it outright),
 *  - a Windows drive letter prefix (`C:`...).
 *
 * Pure + exported so the guarantee is unit-testable in isolation. `rel` is the
 * POSIX path we intend to store; callers build it from `path.posix` joins.
 */
export function assertSafeZipEntry(rel: string): void {
  const bad = (why: string): never => {
    throw new CliError(`refusing unsafe zip entry "${rel}": ${why}`, 2);
  };
  if (rel.length === 0) bad("empty path");
  if (rel.includes("\\")) bad("contains a backslash");
  if (/^[a-zA-Z]:/.test(rel)) bad("looks like a drive-letter path");
  if (rel.startsWith("/")) bad("is an absolute path");
  const segments = rel.split("/");
  if (segments.some((s) => s === "..")) bad("contains a '..' segment");
}

/** True iff `p` exists (file or dir). */
async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Push a single recorded artifact file onto `entries`, guarding its archive path
 * and warning-then-skipping when the source is missing on disk. `relInDir` is
 * the file's path RELATIVE to the manifest entry's `dir`.
 */
async function pushFile(
  entries: ZipEntry[],
  warn: (msg: string) => void,
  fileDirAbs: string,
  fileRelDir: string,
  relInDir: string,
): Promise<void> {
  const abs = path.join(fileDirAbs, relInDir);
  const rel = path.posix.join(fileRelDir, relInDir);
  assertSafeZipEntry(rel);
  if (!(await pathExists(abs))) {
    warn(`zip: recorded artifact missing on disk, skipping: ${rel}`);
    return;
  }
  entries.push({ abs, rel });
}

/**
 * Recursively push every file under `subdirRelInDir` (a directory relative to
 * the manifest entry's `dir`, e.g. `assets/images` or `pdf-parts`). Missing dir
 * → warn + skip. Each contained file's archive path is guard-checked.
 */
async function pushTree(
  entries: ZipEntry[],
  warn: (msg: string) => void,
  fileDirAbs: string,
  fileRelDir: string,
  subdirRelInDir: string,
): Promise<void> {
  const rootAbs = path.join(fileDirAbs, subdirRelInDir);
  if (!(await pathExists(rootAbs))) {
    warn(
      `zip: recorded directory missing on disk, skipping: ${path.posix.join(
        fileRelDir,
        subdirRelInDir,
      )}`,
    );
    return;
  }

  async function walk(absDir: string, relDir: string): Promise<void> {
    const ents = await readdir(absDir, { withFileTypes: true });
    for (const ent of ents) {
      const childAbs = path.join(absDir, ent.name);
      const childRel = path.posix.join(relDir, ent.name);
      if (ent.isDirectory()) {
        await walk(childAbs, childRel);
      } else if (ent.isFile()) {
        assertSafeZipEntry(childRel);
        entries.push({ abs: childAbs, rel: childRel });
      }
      // Symlinks / sockets / fifos are intentionally skipped.
    }
  }

  await walk(rootAbs, path.posix.join(fileRelDir, subdirRelInDir));
}

/** Does a pdf artifact represent KEPT-UNMERGED parts (note, no merged path)? */
function isUnmergedPdf(pdf: ManifestArtifactEntry): boolean {
  return pdf.path === undefined && pdf.note !== undefined;
}

/**
 * Build the ordered allowlist of entries from the manifest doc. Run-level files
 * (`manifest.json`, `errors.log`) come first; then, per file entry, only the
 * artifacts the manifest actually recorded.
 */
async function buildAllowlist(
  outRoot: string,
  doc: ManifestDoc,
  warn: (msg: string) => void,
): Promise<ZipEntry[]> {
  const entries: ZipEntry[] = [];

  // Run-level: the manifest itself is always present (we just read it).
  entries.push({
    abs: path.join(outRoot, MANIFEST_NAME),
    rel: MANIFEST_NAME,
  });
  // errors.log only exists when at least one step failed.
  const errAbs = path.join(outRoot, ERROR_LOG_NAME);
  if (await pathExists(errAbs)) {
    entries.push({ abs: errAbs, rel: ERROR_LOG_NAME });
  }

  for (const entry of Object.values(doc.files)) {
    // Since resolveRunOptions now resolves --out to absolute, entry.dir is
    // absolute in all manifests written by the current tool.  For legacy or
    // hand-edited manifests that carry a RELATIVE dir we try both
    // interpretations and pick the one that exists inside the output root:
    //   1. cwd-relative (path.resolve(entry.dir)) — what the buggy pre-fix
    //      version wrote when --out was relative (e.g. "./acme/Team/File-…").
    //   2. outRoot-relative (path.resolve(outRoot, entry.dir)) — what a
    //      hand-edited manifest or future tool variation would intend.
    // If neither resolves inside the root we warn + skip (existing behaviour).
    let fileDirAbs: string;
    if (path.isAbsolute(entry.dir)) {
      fileDirAbs = entry.dir;
    } else {
      // Try cwd-relative first (migration of manifests written before this fix).
      const cwdAbs = path.resolve(entry.dir);
      const cwdRel = path.relative(outRoot, cwdAbs);
      if (
        !cwdRel.startsWith("..") &&
        cwdRel !== "" &&
        (await pathExists(cwdAbs))
      ) {
        fileDirAbs = cwdAbs;
      } else {
        // Fall back to outRoot-relative (hand-edited / future convention).
        fileDirAbs = path.resolve(outRoot, entry.dir);
      }
    }
    // The archive-relative dir: make it relative to the output root and POSIX.
    const relDirNative = path.relative(outRoot, fileDirAbs);
    const fileRelDir = relDirNative.split(path.sep).join("/");
    // A dir that resolves OUTSIDE the output root is a corrupt/hostile manifest
    // value — never include its artifacts.
    if (fileRelDir === "" || fileRelDir.startsWith("..")) {
      warn(`zip: skipping file with out-of-tree dir "${entry.dir}"`);
      continue;
    }

    const a = entry.artifacts;

    if (a.meta) {
      await pushFile(entries, warn, fileDirAbs, fileRelDir, "meta.json");
    }
    if (a.thumbnail) {
      await pushFile(entries, warn, fileDirAbs, fileRelDir, "thumbnail.png");
    }
    if (a.json) {
      await pushFile(entries, warn, fileDirAbs, fileRelDir, "document.json");
    }
    if (a.pdf) {
      if (a.pdf.path !== undefined) {
        // Merged PDF: one recorded file (the sanitized {name}.pdf).
        await pushFile(entries, warn, fileDirAbs, fileRelDir, a.pdf.path);
      } else if (isUnmergedPdf(a.pdf)) {
        // Kept-unmerged: the parts live under pdf-parts/.
        await pushTree(entries, warn, fileDirAbs, fileRelDir, "pdf-parts");
      }
    }
    if (a.assets) {
      // assets are recorded with path "assets/images" only when count > 0;
      // a count-0 assets run produced no directory, so there's nothing to add.
      if (a.assets.path !== undefined) {
        await pushTree(entries, warn, fileDirAbs, fileRelDir, a.assets.path);
      }
    }
    if (a.fig?.path !== undefined) {
      await pushFile(entries, warn, fileDirAbs, fileRelDir, a.fig.path);
    }
  }

  return entries;
}

/**
 * Zip a completed export at `outRoot` into `destZip` using the ALLOWLIST derived
 * from `doc` (the loaded manifest). Returns the resulting archive's byte size
 * and the number of entries written.
 *
 * The archive streams to a sibling `.part` temp file and is renamed over
 * `destZip` only after a clean finalize (overwriting any prior archive
 * atomically). Default zlib compression.
 *
 * @param warn optional sink for non-fatal warnings (missing recorded artifacts,
 *   out-of-tree dirs). Defaults to a stderr writer.
 */
export async function zipExport(
  outRoot: string,
  doc: ManifestDoc,
  destZip: string,
  warn: (msg: string) => void = (m) => process.stderr.write(`${m}\n`),
): Promise<{ bytes: number; entries: number }> {
  const entries = await buildAllowlist(outRoot, doc, warn);

  const tmp = partFilePath(destZip);
  const output = createWriteStream(tmp);
  const archive = new ZipArchive({ zlib: { level: 6 } });

  // Surface the first stream/archive error as a CliError(2). archiver emits
  // 'warning' for non-fatal issues (e.g. ENOENT on a vanished file) and 'error'
  // for fatal ones; we treat a fatal error as run-aborting.
  const done = new Promise<void>((resolve, reject) => {
    output.on("close", () => resolve());
    output.on("error", reject);
    archive.on("error", (err: Error) => reject(err));
    archive.on("warning", (err: Error & { code?: string }) => {
      // A vanished entry is non-fatal — log and continue; anything else is fatal.
      if (err.code === "ENOENT") {
        warn(`zip: ${err.message}`);
      } else {
        reject(err);
      }
    });
  });

  archive.pipe(output);
  for (const e of entries) {
    archive.file(e.abs, { name: e.rel });
  }
  await archive.finalize();
  try {
    await done;
  } catch (err) {
    // Clean up the partial temp file before surfacing the failure.
    try {
      await unlink(tmp);
    } catch {
      // best-effort
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(`zip failed: ${message}`, 2);
  }

  // Atomically move the finished archive into place.
  await rename(tmp, destZip);
  const { size } = await stat(destZip);
  return { bytes: size, entries: entries.length };
}
