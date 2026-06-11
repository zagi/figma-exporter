/**
 * A fake {@link FigDownloader} for pipeline/step tests. NEVER imports playwright.
 *
 * It records call counts and per-file behaviour so tests can assert lane
 * semantics (one downloadFig per file, fail-fast on auth, isolation from REST,
 * close exactly once) and verify the on-disk `.fig` content without a browser.
 */

import { writeFile } from "node:fs/promises";
import { FigAuthError, type FigDownloader } from "../../src/fig/downloader.js";

/** How the fake should respond to `downloadFig` for a given file key. */
export type FigBehavior =
  | { kind: "ok"; content?: string }
  | { kind: "error"; message?: string }
  | { kind: "auth" };

export interface FakeFigOptions {
  /** Per-file-key behaviour. Defaults to `{ kind: "ok" }` for unlisted keys. */
  behaviors?: Record<string, FigBehavior>;
  /** Default behaviour for keys not in `behaviors` (default: ok). */
  defaultBehavior?: FigBehavior;
  /** Make ensureReady reject (e.g. with FigAuthError) — simulates a bad session. */
  ensureReadyError?: Error;
}

export class FakeFigDownloader implements FigDownloader {
  ensureReadyCalls = 0;
  closeCalls = 0;
  /** File keys passed to downloadFig, in call order. */
  downloadCalls: string[] = [];
  /** Per-key call counts for downloadFig (asserts "once per file"). */
  downloadCallCounts: Record<string, number> = {};

  constructor(private readonly opts: FakeFigOptions = {}) {}

  ensureReady(): Promise<void> {
    this.ensureReadyCalls += 1;
    if (this.opts.ensureReadyError) {
      return Promise.reject(this.opts.ensureReadyError);
    }
    return Promise.resolve();
  }

  async downloadFig(
    fileKey: string,
    destPath: string,
  ): Promise<{ bytes: number }> {
    this.downloadCalls.push(fileKey);
    this.downloadCallCounts[fileKey] =
      (this.downloadCallCounts[fileKey] ?? 0) + 1;

    const behavior =
      this.opts.behaviors?.[fileKey] ??
      this.opts.defaultBehavior ??
      ({ kind: "ok" } as FigBehavior);

    if (behavior.kind === "auth") {
      throw new FigAuthError();
    }
    if (behavior.kind === "error") {
      throw new Error(behavior.message ?? "fake fig download failed");
    }

    // ok: write fake .fig content so tests can read it back.
    const content = behavior.content ?? `fig-kiwi:${fileKey}`;
    await writeFile(destPath, content, "utf8");
    return { bytes: Buffer.byteLength(content) };
  }

  close(): Promise<void> {
    this.closeCalls += 1;
    return Promise.resolve();
  }
}

/** Re-export for convenience in tests. */
export { FigAuthError };
