/**
 * The .fig downloader SEAM.
 *
 * This module defines ONLY the contract the rest of the app depends on — the
 * {@link FigDownloader} interface and {@link FigAuthError}. It deliberately has
 * NO playwright import (and no dynamic import either): the pipeline, the fig
 * step, and the tests all program against this interface, and the heavy browser
 * implementation lives in `./playwright.ts` behind {@link createPlaywrightFigDownloader}.
 *
 * Keeping the seam playwright-free means:
 *  - tests can supply a fake downloader without ever loading playwright-core;
 *  - importing types from here never pulls the browser dependency into a module
 *    graph that doesn't need it.
 */

import { CliError } from "../util/errors.js";

/**
 * Drives a real browser to download a Figma file's true `.fig` binary.
 *
 * Lifecycle: {@link ensureReady} once (launches the browser, verifies the saved
 * session is authenticated), then {@link downloadFig} per file (reusing the
 * browser), then {@link close} exactly once. Implementations may memoize
 * ensureReady internally so repeated calls are cheap.
 */
export interface FigDownloader {
  /**
   * Launch the browser (if not already) and confirm the saved session is
   * authenticated. Throws {@link FigAuthError} when the session is missing or
   * expired (the caller fails the fig work fast rather than retrying login).
   * Idempotent: safe to call before every file.
   *
   * `signal` (when supplied) lets an in-flight launch/probe be interrupted: an
   * abort closes the page/context so the pending navigation rejects promptly,
   * and the implementation rethrows a {@link CancelledError}.
   */
  ensureReady(signal?: AbortSignal): Promise<void>;
  /**
   * Download the `.fig` for `fileKey` to `destPath` (an absolute path). Resolves
   * with the byte count on success. Throws {@link FigAuthError} if the session
   * turns out to be unauthenticated mid-run, or a generic Error on any other
   * failure (the implementation owns its own single retry on a fresh page).
   *
   * `signal` (when supplied) interrupts an in-flight download attempt: an abort
   * tears the page/context down so the long editor-load / download waits reject
   * promptly, and the implementation rethrows a {@link CancelledError} (it never
   * classifies a real crash as a cancel).
   */
  downloadFig(
    fileKey: string,
    destPath: string,
    signal?: AbortSignal,
  ): Promise<{ bytes: number }>;
  /** Tear down the browser/context. Never throws. */
  close(): Promise<void>;
}

/**
 * The browser session is missing or no longer authenticated. exitCode 3 (auth)
 * mirrors the REST-side AuthError; the default message names the command that
 * fixes it. The fig lane treats this as fatal for ALL remaining fig work (a
 * mid-run re-login is never attempted).
 */
export class FigAuthError extends CliError {
  constructor(
    message = "no valid browser session — run `figma-exporter login --browser` to sign in to figma.com",
  ) {
    super(message, 3);
    this.name = "FigAuthError";
  }
}
