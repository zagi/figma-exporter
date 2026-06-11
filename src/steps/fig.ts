/**
 * `fig` step: download one file's true `.fig` binary via the browser downloader.
 *
 * Unlike the REST steps, this one does NOT talk to the Figma API — it asks the
 * pipeline-provided {@link ExportContext.fig} factory for a (memoized)
 * {@link FigDownloader}, ensures it's ready, and downloads the `.fig` to
 * `{file.dir}/{sanitized name}.fig`.
 *
 * Auth handling: a {@link FigAuthError} from the downloader is RE-THROWN as-is.
 * It is the flag the fig lane keys on to fail-fast ALL remaining fig work with a
 * single "run login" message — we never retry login mid-run. Any other error is
 * a normal per-file step failure (the single retry already happened INSIDE the
 * downloader, on a fresh page).
 */

import { FigAuthError } from "../fig/downloader.js";
import type { ExportContext, PlannedFile } from "../types.js";
import { CliError } from "../util/errors.js";
import { sanitizeName } from "../util/fs.js";

export interface FigStepResult {
  bytes: number;
  /** Relative primary-artifact filename (for the manifest's freshness path). */
  path: string;
}

/** The relative `.fig` filename for a planned file (sanitized name + .fig). */
export function figFileName(file: PlannedFile): string {
  return `${sanitizeName(file.name)}.fig`;
}

export async function runFigStep(
  ctx: ExportContext,
  file: PlannedFile,
): Promise<FigStepResult> {
  if (ctx.fig === undefined) {
    // Defensive: the lane only runs this step when opts.fig is set, which is
    // also when the command wires ctx.fig. A missing factory is a wiring bug.
    throw new CliError("internal: fig downloader factory not configured", 1);
  }

  const downloader = await ctx.fig();
  try {
    // Pass the run signal so an abort can interrupt the (browser-bound, possibly
    // minutes-long) editor-load / download waits instead of letting them run on.
    await downloader.ensureReady(ctx.signal);
    const relName = figFileName(file);
    const dest = `${file.dir}/${relName}`;
    const { bytes } = await downloader.downloadFig(file.key, dest, ctx.signal);
    return { bytes, path: relName };
  } catch (err) {
    // Re-throw the auth flag unchanged so the lane can fail-fast everything.
    if (err instanceof FigAuthError) throw err;
    throw err;
  }
}
