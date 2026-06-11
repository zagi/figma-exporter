/**
 * Resume-aware manifest store (`<out>/manifest.json`).
 *
 * The manifest is the source of truth for incremental re-exports: it records,
 * per file key, the `lastModified` (value + clock source) seen at export time
 * and which artifacts were produced (or intentionally skipped). On a rerun:
 *  - `isFresh` answers "is this artifact still up to date?" — the manifest entry
 *    must match the file's `lastModified` BOTH in value and source (the two come
 *    from different Figma clocks — see DiscoveredFile), and, unless the entry is
 *    a recorded skip, the primary artifact file must still exist on disk.
 *  - `beginFile` reconciles a moved directory (file renamed → new dir name) and
 *    clears artifacts when `lastModified` changed.
 *
 * Durability: every mutator persists the whole manifest atomically (write to a
 * sibling temp file, then rename). A failed step writes NO entry, so a resume
 * retries it. A corrupt/unparseable existing manifest is preserved as
 * `manifest.json.corrupt-<epoch>` and a fresh manifest is started — we never
 * guess at partially-valid contents.
 */

import type { Dirent } from "node:fs";
import { access, readdir, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type {
  ArtifactKind,
  ManifestArtifactEntry,
  ManifestDoc,
  ManifestFileEntry,
  ManifestStore,
  MarkDoneInfo,
  PlannedFile,
} from "../types.js";
import { atomicWriteJson, PART_SUFFIX_PATTERN } from "../util/fs.js";

const MANIFEST_NAME = "manifest.json";
const MANIFEST_VERSION = 1 as const;

/**
 * The primary on-disk artifact for each kind, relative to a file's `dir`.
 * `isFresh` checks this path exists (unless the manifest entry is a skip).
 *
 * `pdf` has no FIXED primary file (its name derives from the sanitized file
 * name), so it maps to `null` here and instead records its output filename as
 * the artifact's `path` at markDone time; `isFresh` resolves that recorded path.
 * `assets`/`fig` land in later phases (a tree / a .fig blob) and still rely on
 * the manifest entry for freshness for now; the map is structured so those
 * phases can refine it.
 */
const PRIMARY_ARTIFACT_FILE: Record<ArtifactKind, string | null> = {
  meta: "meta.json",
  thumbnail: "thumbnail.png",
  json: "document.json",
  pdf: null,
  assets: null,
  fig: null,
};

/**
 * Resolve the absolute primary-artifact path for a kind, or null if there is
 * none to check.
 *
 * Two sources, in order:
 *  1. A fixed per-kind filename ({@link PRIMARY_ARTIFACT_FILE}), e.g. meta.json.
 *  2. A per-artifact recorded RELATIVE `path` (kinds with no fixed primary file,
 *     e.g. `pdf` stores `{sanitized}.pdf` at markDone time).
 *
 * Returns null only when neither is available — `isFresh` then treats the
 * artifact as not-fresh (for a kind that needs an on-disk file but recorded no
 * path), or as fresh when the kind genuinely has no primary file.
 */
function primaryArtifactPath(
  entry: ManifestFileEntry,
  kind: ArtifactKind,
  artifact: ManifestArtifactEntry,
): string | null {
  const fixed = PRIMARY_ARTIFACT_FILE[kind];
  if (fixed !== null) return path.join(entry.dir, fixed);
  if (artifact.path !== undefined) return path.join(entry.dir, artifact.path);
  return null;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate a parsed JSON value as a ManifestDoc. Returns the doc or null if the
 * shape is wrong (→ caller treats it as corrupt). Intentionally strict: any
 * structural surprise means we start fresh rather than risk a bad skip/rename.
 */
function asManifestDoc(value: unknown): ManifestDoc | null {
  if (value === null || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (v.manifestVersion !== MANIFEST_VERSION) return null;
  if (typeof v.updatedAt !== "string") return null;
  if (v.files === null || typeof v.files !== "object") return null;

  const files = v.files as Record<string, unknown>;
  for (const [key, entryRaw] of Object.entries(files)) {
    if (entryRaw === null || typeof entryRaw !== "object") return null;
    const e = entryRaw as Record<string, unknown>;
    if (typeof e.name !== "string") return null;
    if (typeof e.dir !== "string") return null;
    const lm = e.lastModified;
    if (lm === null || typeof lm !== "object") return null;
    const lmObj = lm as Record<string, unknown>;
    if (typeof lmObj.value !== "string") return null;
    if (lmObj.source !== "listing" && lmObj.source !== "meta") return null;
    if (e.artifacts === null || typeof e.artifacts !== "object") return null;
    void key;
  }

  return value as ManifestDoc;
}

/**
 * Read and validate the manifest doc at `<outRoot>/manifest.json`, or return
 * null when it is absent / unparseable / structurally invalid. Read-only: unlike
 * {@link openManifest} it never rewrites or quarantines a bad file. Used by the
 * zip step, which needs the recorded artifact allowlist after a run.
 */
export async function readManifestDoc(
  outRoot: string,
): Promise<ManifestDoc | null> {
  const manifestPath = path.join(outRoot, MANIFEST_NAME);
  try {
    const raw = await readFile(manifestPath, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    return asManifestDoc(parsed);
  } catch {
    return null;
  }
}

export async function openManifest(outRoot: string): Promise<ManifestStore> {
  const manifestPath = path.join(outRoot, MANIFEST_NAME);

  let doc: ManifestDoc;
  try {
    const raw = await readFile(manifestPath, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    const valid = parsed === undefined ? null : asManifestDoc(parsed);
    if (valid === null) {
      // Corrupt/unparseable: preserve the old file and start fresh.
      const corruptPath = `${manifestPath}.corrupt-${Date.now()}`;
      try {
        await rename(manifestPath, corruptPath);
      } catch {
        // If even the rename fails, proceed with a fresh manifest in memory;
        // the next save() will overwrite the bad file.
      }
      process.stderr.write(
        `warning: ${MANIFEST_NAME} was unparseable; moved to ${path.basename(
          corruptPath,
        )} and started fresh\n`,
      );
      doc = freshDoc();
    } else {
      doc = valid;
    }
  } catch {
    // Missing manifest → fresh.
    doc = freshDoc();
  }

  // Serialize writes. Files export CONCURRENTLY, so markDone/markSkipped (which
  // auto-save) fire from multiple in-flight files at once. Two atomic writes
  // racing on the same path can land out of order — an earlier snapshot's rename
  // completing AFTER a later one would silently drop artifact records. We chain
  // saves so they never overlap, and each runs against the LATEST in-memory doc.
  let writeChain: Promise<void> = Promise.resolve();
  async function save(): Promise<void> {
    const run = writeChain.then(async () => {
      doc.updatedAt = new Date().toISOString();
      // Serialize the current doc state at write time (after the prior write),
      // so the on-disk file always reflects every mutation made so far.
      await atomicWriteJson(manifestPath, doc);
    });
    // Keep the chain alive even if this write rejects, so a single failed write
    // doesn't wedge all future saves.
    writeChain = run.catch(() => {});
    return run;
  }

  function ensureEntry(file: PlannedFile): ManifestFileEntry {
    const existing = doc.files[file.key];
    if (existing) return existing;
    const created: ManifestFileEntry = {
      name: file.name,
      dir: file.dir,
      lastModified: {
        value: file.lastModified,
        source: file.lastModifiedSource,
      },
      artifacts: {},
    };
    doc.files[file.key] = created;
    return created;
  }

  async function isFresh(
    file: PlannedFile,
    kind: ArtifactKind,
  ): Promise<boolean> {
    const entry = doc.files[file.key];
    if (!entry) return false;
    if (
      entry.lastModified.value !== file.lastModified ||
      entry.lastModified.source !== file.lastModifiedSource
    ) {
      return false;
    }
    const artifact = entry.artifacts[kind];
    if (!artifact) return false;
    // A recorded skip counts as fresh (we deliberately produced nothing).
    if (artifact.skipped !== undefined) return true;
    // For assets: partial results (skippedAssets > 0) are stale regardless of
    // whether an on-disk path exists — gaps must be refilled on the next run.
    // Check this BEFORE the path-exists gate so a partial run with a real
    // assets/images dir is still treated as incomplete.
    if (kind === "assets" && (artifact.skippedAssets ?? 0) > 0) return false;
    const primary = primaryArtifactPath(entry, kind, artifact);
    if (primary !== null) return pathExists(primary);
    // No path to verify. Two sub-cases:
    //
    // `pdf` always records its output path at markDone (the sanitized filename);
    // a pdf entry without one means an older-format manifest → treat as stale so
    // the step re-runs and records the path properly.
    //
    // `assets` records path "assets/images" only when count > 0. When count === 0
    // there is no directory on disk to verify — the manifest entry ALONE is the
    // evidence that the fills map was empty and no work needed. Rule:
    //   • artifact has no path AND count === 0 recorded → fresh (no-op run)
    //   • artifact has no path AND count > 0 (or count absent) → stale
    //   • artifact has a path → verified above via pathExists
    // Guard the count-0 rule to `assets` so phase 9's `fig` kind must opt in
    // deliberately (a fig artifact with count=0 has no such exemption).
    if (kind === "pdf") return false;
    if (kind === "assets") return artifact.count === 0;
    // Any other path-less kind (e.g. future `fig`): not fresh unless it opts in.
    return false;
  }

  async function beginFile(
    file: PlannedFile,
  ): Promise<{ renamedFrom?: string; orphanedDir?: string }> {
    const existing = doc.files[file.key];
    let renamedFrom: string | undefined;
    let orphanedDir: string | undefined;

    if (existing && existing.dir !== file.dir) {
      const oldDir = existing.dir;
      const newDir = file.dir;
      // Only attempt the move when the old dir exists and the new one doesn't,
      // and both are under the output root (defence-in-depth — they always are
      // for planned files). On failure we keep going (orphan policy) and let the
      // caller warn; the upsert below repoints the entry at the new dir either
      // way, so a fresh export populates it.
      const bothUnderRoot =
        isUnder(outRoot, oldDir) && isUnder(outRoot, newDir);
      if (bothUnderRoot) {
        const oldExists = await pathExists(oldDir);
        const newExists = await pathExists(newDir);
        if (oldExists && !newExists) {
          try {
            await rename(oldDir, newDir);
            renamedFrom = oldDir;
          } catch {
            // Rename failed (e.g. cross-device, permissions): leave the old dir
            // as an orphan; the new dir will be populated fresh.
            renamedFrom = undefined;
          }
        } else if (oldExists && newExists) {
          // Collision: both old and new exist — cannot rename, so mark old as orphaned.
          orphanedDir = oldDir;
        }
        // If oldExists is false, there's nothing to move or orphan.
      }
    }

    const entry = ensureEntry(file);

    // lastModified changed (value or source) → previous artifacts are stale.
    if (
      entry.lastModified.value !== file.lastModified ||
      entry.lastModified.source !== file.lastModifiedSource
    ) {
      entry.artifacts = {};
    }

    // Upsert identity fields.
    entry.name = file.name;
    entry.dir = file.dir;
    entry.lastModified = {
      value: file.lastModified,
      source: file.lastModifiedSource,
    };

    await save();
    return {
      ...(renamedFrom !== undefined ? { renamedFrom } : {}),
      ...(orphanedDir !== undefined ? { orphanedDir } : {}),
    };
  }

  async function markDone(
    key: string,
    kind: ArtifactKind,
    info?: MarkDoneInfo,
  ): Promise<void> {
    const entry = doc.files[key];
    if (!entry) {
      // Defensive: markDone without a prior beginFile. Skip silently — there is
      // no identity/lastModified to anchor the entry to.
      return;
    }
    entry.artifacts[kind] = {
      at: new Date().toISOString(),
      ...(info?.bytes !== undefined ? { bytes: info.bytes } : {}),
      ...(info?.count !== undefined ? { count: info.count } : {}),
      ...(info?.pages !== undefined ? { pages: info.pages } : {}),
      ...(info?.skippedFrames !== undefined
        ? { skippedFrames: info.skippedFrames }
        : {}),
      ...(info?.path !== undefined ? { path: info.path } : {}),
      ...(info?.note !== undefined ? { note: info.note } : {}),
      ...(info?.skippedAssets !== undefined
        ? { skippedAssets: info.skippedAssets }
        : {}),
    };
    await save();
  }

  async function markSkipped(
    key: string,
    kind: ArtifactKind,
    reason: string,
  ): Promise<void> {
    const entry = doc.files[key];
    if (!entry) return;
    entry.artifacts[kind] = {
      at: new Date().toISOString(),
      skipped: reason,
    };
    await save();
  }

  return { isFresh, beginFile, markDone, markSkipped, save };
}

function freshDoc(): ManifestDoc {
  return {
    manifestVersion: MANIFEST_VERSION,
    updatedAt: new Date().toISOString(),
    files: {},
  };
}

/** True if `child` is `dir` or nested under it (after normalisation). */
function isUnder(dir: string, child: string): boolean {
  const rel = path.relative(dir, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Recursively remove leftover `.part-<pid>-<rand>` temp files under `outRoot`
 * (crash residue from an interrupted atomic write or download). Returns the
 * number removed. Missing root → 0. Errors on individual entries are ignored so
 * a sweep never blocks an export.
 */
export async function sweepPartFiles(outRoot: string): Promise<number> {
  let removed = 0;

  async function walk(dir: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(full);
      } else if (ent.isFile() && PART_SUFFIX_PATTERN.test(ent.name)) {
        try {
          await unlink(full);
          removed += 1;
        } catch {
          // ignore — best effort
        }
      }
    }
  }

  await walk(outRoot);
  return removed;
}
