/**
 * Shared test helpers for the export pipeline: build a PlannedFile and an
 * ExportContext with sensible defaults. A no-op reporter and a stub manifest
 * keep step-level tests focused on the step under test.
 */

import path from "node:path";
import type { FigmaApi } from "../../src/api/client.js";
import type {
  ArtifactKind,
  ArtifactState,
  ExportContext,
  FileResult,
  ManifestStore,
  PlannedFile,
  Reporter,
  ResolvedOptions,
} from "../../src/types.js";

/** A reporter that records every call for assertions. */
export class RecordingReporter implements Reporter {
  fileStarts: Array<{ key: string; i: number; n: number }> = [];
  steps: Array<{
    key: string;
    step: ArtifactKind;
    state: ArtifactState | "running";
    detail?: string;
  }> = [];
  warns: string[] = [];
  dones: FileResult[][] = [];

  fileStart(f: PlannedFile, i: number, n: number): void {
    this.fileStarts.push({ key: f.key, i, n });
  }
  step(
    f: PlannedFile,
    step: ArtifactKind,
    state: ArtifactState | "running",
    detail?: string,
  ): void {
    this.steps.push({ key: f.key, step, state, detail });
  }
  warn(msg: string): void {
    this.warns.push(msg);
  }
  done(results: FileResult[]): void {
    this.dones.push(results);
  }
}

/** A manifest stub: never fresh, records mutations, no persistence. */
export function stubManifest(
  overrides: Partial<ManifestStore> = {},
): ManifestStore {
  return {
    isFresh: async () => false,
    beginFile: async () => ({}),
    markDone: async () => {},
    markSkipped: async () => {},
    save: async () => {},
    ...overrides,
  };
}

export function defaultOptions(
  overrides: Partial<ResolvedOptions> = {},
): ResolvedOptions {
  return {
    out: "/tmp/out",
    zip: false,
    pdf: false,
    assets: false,
    fig: false,
    json: true,
    meta: true,
    thumbnail: true,
    force: false,
    concurrency: 4,
    rpm: 6000,
    headed: false,
    figTimeoutS: 120,
    ...overrides,
  };
}

export interface MakeCtxArgs {
  api: FigmaApi;
  opts?: Partial<ResolvedOptions>;
  manifest?: ManifestStore;
  report?: Reporter;
  signal?: AbortSignal;
}

export function makeCtx(args: MakeCtxArgs): ExportContext {
  const opts = defaultOptions(args.opts);
  return {
    api: args.api,
    opts,
    manifest: args.manifest ?? stubManifest(),
    report: args.report ?? new RecordingReporter(),
    ...(args.signal ? { signal: args.signal } : {}),
  };
}

/** Build a PlannedFile whose `dir` is `outDir` directly (flat, for step tests). */
export function plannedFor(
  key: string,
  name: string,
  outDir: string,
  overrides: Partial<PlannedFile> = {},
): PlannedFile {
  return {
    key,
    name,
    thumbnailUrl: null,
    lastModified: "2026-01-01T00:00:00Z",
    lastModifiedSource: "listing",
    team: null,
    project: null,
    dir: outDir,
    relDir: path.basename(outDir),
    ...overrides,
  };
}
