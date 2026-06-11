/**
 * Minimal plain-text progress reporter. The rich wizard UI lands in phase 6;
 * this keeps the pipeline observable in the meantime and serves as the headless
 * (non-TTY) fallback.
 */

import type {
  ArtifactKind,
  ArtifactState,
  FileResult,
  PlannedFile,
  Reporter,
} from "../types.js";

export class PlainReporter implements Reporter {
  fileStart(f: PlannedFile, i: number, n: number): void {
    console.log(`[${i + 1}/${n}] ${f.relDir}`);
  }

  step(
    _f: PlannedFile,
    step: ArtifactKind,
    state: ArtifactState | "running",
    detail?: string,
  ): void {
    const suffix = detail ? ` (${detail})` : "";
    console.log(`    ${step}: ${state}${suffix}`);
  }

  warn(msg: string): void {
    console.log(`warning: ${msg}`);
  }

  done(results: FileResult[]): void {
    const files = results.length;
    let done = 0;
    let failed = 0;
    for (const r of results) {
      for (const state of Object.values(r.artifacts)) {
        if (state === "done") done += 1;
        else if (state === "failed") failed += 1;
      }
    }
    console.log(
      `done: ${files} file(s), ${done} artifact(s) written, ${failed} failed`,
    );
  }
}
