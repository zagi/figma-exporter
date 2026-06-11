/**
 * Shared domain types used across phases. Later phases extend these with
 * additional fields (e.g. selection, sanitization, output paths).
 */

import type { FigmaApi } from "./api/client.js";
import type { FigDownloader } from "./fig/downloader.js";

export interface DiscoveredFile {
  key: string;
  name: string;
  thumbnailUrl: string | null;
  lastModified: string;
  /**
   * Which API clock `lastModified` came from. Team-listed files use the
   * project-listing `last_modified`; direct `--file` refs use meta
   * `last_touched_at`. These are DIFFERENT clocks, so freshness comparison must
   * match BOTH the value AND the source — see manifest `isFresh`.
   */
  lastModifiedSource: "listing" | "meta";
  /** null for direct --file refs not associated with any team */
  team: { id: string; name: string } | null;
  /** null for direct --file refs not associated with any project */
  project: { id: string; name: string } | null;
}

export interface DiscoveredProject {
  id: string;
  name: string;
  files: DiscoveredFile[];
}

export interface DiscoveredTeam {
  id: string;
  name: string;
  projects: DiscoveredProject[];
}

export interface DiscoveredTree {
  teams: DiscoveredTeam[];
  directFiles: DiscoveredFile[];
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Export pipeline (phase 5+).
// ---------------------------------------------------------------------------

/**
 * A per-file artifact. `pdf`/`assets`/`fig` are wired in later phases; their
 * slots exist here so the manifest/plan/registry types are stable from phase 5.
 */
export type ArtifactKind =
  | "meta"
  | "thumbnail"
  | "json"
  | "pdf"
  | "assets"
  | "fig";

/**
 * All artifact kinds in canonical (export/display) order. The summary table
 * orders its columns by this array; keep it in sync with {@link ArtifactKind}.
 */
export const ARTIFACT_KINDS = [
  "meta",
  "thumbnail",
  "json",
  "pdf",
  "assets",
  "fig",
] as const satisfies readonly ArtifactKind[];

/**
 * Outcome of one artifact step for one file:
 *  - `done`    — produced this run
 *  - `fresh`   — already up to date, skipped via the manifest
 *  - `skipped` — intentionally not produced (e.g. no thumbnail available)
 *  - `failed`  — errored this run (no manifest entry written → retried on resume)
 */
export type ArtifactState = "done" | "fresh" | "skipped" | "failed";

/**
 * A {@link DiscoveredFile} with its resolved on-disk location.
 *  - `dir`    absolute output directory for this file's artifacts
 *  - `relDir` POSIX-separated path of `dir` relative to the output root
 */
export interface PlannedFile extends DiscoveredFile {
  dir: string;
  relDir: string;
}

/** Per-file result accumulated by the pipeline (one entry per planned file). */
export interface FileResult {
  key: string;
  name: string;
  relDir: string;
  durationMs: number;
  artifacts: Partial<Record<ArtifactKind, ArtifactState>>;
  errors: Array<{ step: ArtifactKind; message: string }>;
}

/** Fully-resolved export options (defaults + flags merged upstream). */
export interface ResolvedOptions {
  out: string;
  zip: boolean;
  pdf: boolean;
  assets: boolean;
  fig: boolean;
  json: boolean;
  meta: boolean;
  thumbnail: boolean;
  force: boolean;
  concurrency: number;
  rpm: number;
  /**
   * Maximum total of part bytes before the PDF step keeps parts unmerged.
   * Expressed in megabytes (whole number); undefined → the step uses its own
   * default (400 MB).  Set via --pdf-merge-cap.
   */
  pdfMergeCapMb?: number;
  /** Run the .fig browser automation with a visible window. Set via --headed. */
  headed: boolean;
  /**
   * Per-file canvas-attach timeout for the .fig download, in seconds (30–600).
   * Set via --fig-timeout; defaults to 120.
   */
  figTimeoutS: number;
}

/** Progress sink. Phase 6 swaps in a richer wizard reporter. */
export interface Reporter {
  fileStart(f: PlannedFile, i: number, n: number): void;
  step(
    f: PlannedFile,
    step: ArtifactKind,
    state: ArtifactState | "running",
    detail?: string,
  ): void;
  warn(msg: string): void;
  /**
   * Print the final summary. `opts.wallMs` (when supplied) is the run's measured
   * wall-clock duration — used for the totals line instead of the sum of
   * per-file durations, which understates a concurrent run.
   */
  done(results: FileResult[], opts?: { wallMs?: number }): void;
  /** Stop any active progress display with an error message. No-op if idle. */
  abort?(message?: string): void;
}

// ---------------------------------------------------------------------------
// Manifest (phase 5). The interface lives here (not core/manifest.ts) to keep
// ExportContext free of an import cycle through the pipeline modules.
// ---------------------------------------------------------------------------

/** `lastModified` plus the clock it came from; freshness needs both to match. */
export interface ManifestLastModified {
  value: string;
  source: "listing" | "meta";
}

/** One recorded artifact in the manifest. */
export interface ManifestArtifactEntry {
  at: string;
  bytes?: number;
  count?: number;
  pages?: number;
  /** Frames the pdf step rendered-then-dropped (null URL / corrupt part). */
  skippedFrames?: number;
  /**
   * RELATIVE filename of the primary artifact (e.g. `{sanitized}.pdf`), when
   * the kind has no fixed primary path. `isFresh` checks this exists on disk.
   */
  path?: string;
  /** Free-form note (e.g. pdf "parts kept unmerged (exceeds merge cap)"). */
  note?: string;
  /** Present iff the step was intentionally skipped; carries the reason. */
  skipped?: string;
  /**
   * Number of per-ref download failures tolerated in a partial-success assets
   * run. When > 0, isFresh returns false so gaps are refilled on the next run.
   */
  skippedAssets?: number;
}

/** One file's entry in the manifest. */
export interface ManifestFileEntry {
  name: string;
  dir: string;
  lastModified: ManifestLastModified;
  artifacts: Partial<Record<ArtifactKind, ManifestArtifactEntry>>;
}

/** On-disk manifest document (`manifest.json`). */
export interface ManifestDoc {
  manifestVersion: 1;
  updatedAt: string;
  files: Record<string, ManifestFileEntry>;
}

/** Optional success metrics recorded with a completed artifact. */
export interface MarkDoneInfo {
  bytes?: number;
  count?: number;
  pages?: number;
  /** Frames the pdf step rendered-then-dropped (null URL / corrupt part). */
  skippedFrames?: number;
  /** RELATIVE primary-artifact filename, for kinds with no fixed path (pdf). */
  path?: string;
  /** Free-form note recorded alongside the artifact (e.g. pdf merge-cap). */
  note?: string;
  /**
   * Number of per-ref download failures tolerated in a partial assets run.
   * When > 0, the artifact is treated as stale on the next run so gaps refill.
   */
  skippedAssets?: number;
}

/**
 * Stateful, resume-aware manifest. All mutators persist atomically; a failed
 * step writes NO entry, so a resume naturally retries it.
 */
export interface ManifestStore {
  /**
   * True iff `kind` for `file` is already up to date: an entry exists, its
   * `lastModified` value AND source match `file`, and (unless the entry is a
   * recorded skip) the primary artifact file exists on disk.
   */
  isFresh(file: PlannedFile, kind: ArtifactKind): Promise<boolean>;
  /**
   * Reconcile the manifest with `file` before its steps run: handle a directory
   * rename (key seen under a different dir), clear artifacts if `lastModified`
   * changed, and upsert name/dir/lastModified. Returns `renamedFrom` (the old
   * absolute dir) when a rename happened, and `orphanedDir` (the old absolute dir
   * left behind due to a collision) when the new dir already existed, both for
   * reporting.
   */
  beginFile(
    file: PlannedFile,
  ): Promise<{ renamedFrom?: string; orphanedDir?: string }>;
  /** Record a produced artifact and persist. */
  markDone(key: string, kind: ArtifactKind, info?: MarkDoneInfo): Promise<void>;
  /** Record an intentionally-skipped artifact (with reason) and persist. */
  markSkipped(key: string, kind: ArtifactKind, reason: string): Promise<void>;
  /** Persist the manifest atomically. */
  save(): Promise<void>;
}

/** Everything an export step/file/pipeline needs. */
export interface ExportContext {
  api: FigmaApi;
  opts: ResolvedOptions;
  manifest: ManifestStore;
  report: Reporter;
  signal?: AbortSignal;
  /**
   * Memoized factory for the `.fig` browser downloader. Set by the export
   * command ONLY when `opts.fig` is true; the fig lane awaits it once per file
   * (the factory itself caches the single downloader). Absent → no fig work.
   * The pipeline closes the downloader in a finally if it was ever instantiated.
   */
  fig?: () => Promise<FigDownloader>;
}
