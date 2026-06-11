/**
 * The real, browser-driven {@link FigDownloader} (Playwright + system Chrome).
 *
 * playwright-core is imported LAZILY (`await import("playwright-core")` inside
 * methods, never at module top-level) so:
 *  - merely importing this module costs nothing (the seam in `downloader.ts`
 *    stays the dependency boundary);
 *  - a build that doesn't run the fig path never loads the browser package;
 *  - tests that touch the seam never accidentally pull playwright in.
 * The package's TYPES are imported with `import type` — erased at compile time,
 * so they carry no runtime cost.
 *
 * Browser sourcing: we use the user's installed browser, not a Playwright-managed
 * download (the install is `playwright-core` with NO postinstall). The launch
 * chain tries Chrome, then Edge, then an explicit FIGMA_EXPORTER_BROWSER path,
 * then fails with actionable guidance.
 *
 * Strategy per file: open the design editor, wait for the canvas to attach and
 * the document title to settle, ARM a download listener, fire the quick-actions
 * "Save local copy" command, save the download, then verify the bytes aren't an
 * HTML/JSON error masquerading as a file. One retry on a fresh page; a second
 * failure tears down the cached context so the next file relaunches clean.
 */

import { access, readFile, rename } from "node:fs/promises";
import type {
  Browser,
  BrowserContext,
  BrowserType,
  LaunchOptions,
  Page,
} from "playwright-core";
import type { Reporter } from "../types.js";
import { CancelledError, CliError } from "../util/errors.js";
import { partFilePath } from "../util/fs.js";
import { redactor } from "../util/log.js";
import type { FigDownloader } from "./downloader.js";
import { FigAuthError } from "./downloader.js";
import * as ui from "./figma-ui.js";

/**
 * Register every cookie value (≥8 chars) from a Playwright storageState file as
 * a redactor secret, so a live session cookie can never surface in a logged
 * error message or URL. Best-effort: a missing/unparseable file is ignored
 * (the caller already gated on the file existing).
 */
export async function redactSessionCookies(sessionPath: string): Promise<void> {
  try {
    const raw = await readFile(sessionPath, "utf8");
    const parsed = JSON.parse(raw) as { cookies?: Array<{ value?: unknown }> };
    for (const cookie of parsed.cookies ?? []) {
      if (typeof cookie.value === "string" && cookie.value.length >= 8) {
        redactor.add(cookie.value);
      }
    }
  } catch {
    // No cookies to redact (missing/corrupt session) — nothing to do.
  }
}

export interface PlaywrightFigOptions {
  /** Run with a visible window (true) or headless (false). */
  headed: boolean;
  /** Canvas-attach timeout override in seconds (clamped upstream to 30–600). */
  figTimeoutS?: number;
  /** Absolute path to the storageState session file (may not exist yet). */
  sessionPath: string;
  /**
   * Optional reporter for debug-ish detail lines (first-bytes hex, soft magic
   * warnings, the non-fatal title-wait timeout). When absent those are dropped.
   */
  report?: Reporter;
}

/** True if a path exists (used to decide whether to load storageState). */
async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** First `n` bytes of a buffer as lowercase hex, space-separated (for logs). */
function hexPreview(buf: Buffer, n: number): string {
  return [...buf.subarray(0, n)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join(" ");
}

/**
 * Launch a Chromium-based browser via the channel/executable chain, shared by
 * the downloader and the browser-login flow so both source the browser the same
 * way. Tries system Chrome, then Edge, then $FIGMA_EXPORTER_BROWSER, then throws
 * CliError(2) with actionable guidance. `chromium` is passed in by the caller
 * (which performs the lazy `import("playwright-core")`).
 */
export async function launchBrowserChain(
  chromium: BrowserType,
  base: LaunchOptions,
): Promise<Browser> {
  // 1. System Chrome.
  try {
    return await chromium.launch({ ...base, channel: "chrome" });
  } catch {
    // fall through
  }
  // 2. System Edge.
  try {
    return await chromium.launch({ ...base, channel: "msedge" });
  } catch {
    // fall through
  }
  // 3. Explicit executable from the environment.
  const explicit = process.env.FIGMA_EXPORTER_BROWSER;
  if (explicit && explicit.length > 0) {
    try {
      return await chromium.launch({ ...base, executablePath: explicit });
    } catch (err) {
      throw new CliError(
        `failed to launch the browser at FIGMA_EXPORTER_BROWSER (${explicit}): ${
          err instanceof Error ? err.message : String(err)
        }`,
        2,
      );
    }
  }
  throw new CliError(
    "no usable browser found for .fig download — install Google Chrome (or Microsoft Edge), " +
      "or set FIGMA_EXPORTER_BROWSER to a Chromium-based browser executable",
    2,
  );
}

/** Pathname of a URL string, or "" if it cannot be parsed. */
function pathnameOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

/** A pathname that indicates an unauthenticated bounce. */
function isAuthBounce(pathname: string): boolean {
  return pathname.startsWith("/login") || pathname.startsWith("/signup");
}

export function createPlaywrightFigDownloader(
  opts: PlaywrightFigOptions,
): FigDownloader {
  const canvasTimeoutMs =
    opts.figTimeoutS !== undefined
      ? opts.figTimeoutS * 1000
      : ui.CANVAS_TIMEOUT_DEFAULT_MS;

  // The download-event wait is bounded by the LARGER of the fixed floor and the
  // user's --fig-timeout: a long timeout meant for slow editor loads should also
  // give a large file time to serialize and start downloading (M5).
  const downloadTimeoutMs =
    opts.figTimeoutS !== undefined
      ? Math.max(ui.DOWNLOAD_TIMEOUT_MS, opts.figTimeoutS * 1000)
      : ui.DOWNLOAD_TIMEOUT_MS;

  // Cached across the session. A FRESH page is opened per downloadFig call (and
  // again for its single retry), then closed — so DOM/event listeners can't
  // accumulate across files. The browser+context stay cached; a hard failure
  // nulls `context`/`browser` so the next file relaunches from scratch.
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  let ready = false;

  // Abort safety / mutex. `currentAttempt` holds the in-flight guarded operation
  // (ensureReady probe or a download attempt) so close() and the abort teardown
  // can await its settle before/while tearing the browser down — making close()
  // vs an in-flight attempt safe (C3). The fig lane is the only caller and is
  // serial, so at most one attempt is ever in flight.
  let currentAttempt: Promise<unknown> | null = null;

  /** Best-effort detail line via the reporter (dropped if no reporter wired). */
  function detail(msg: string): void {
    opts.report?.warn(msg);
  }

  /** Build the authenticated context (storageState if the session file exists). */
  async function newContext(b: Browser): Promise<BrowserContext> {
    const hasSession = await pathExists(opts.sessionPath);
    if (hasSession) {
      // Defence-in-depth: register the session's live cookie values as secrets so
      // they can never leak into a logged error/URL (cheap; mirrors browser-login).
      await redactSessionCookies(opts.sessionPath);
    }
    return b.newContext({
      locale: ui.FIGMA_LOCALE,
      acceptDownloads: true,
      ...(hasSession ? { storageState: opts.sessionPath } : {}),
    });
  }

  // Launch + context if not already cached. SERIAL-CALLER-ONLY: the fig lane is
  // the sole caller and runs one file at a time, so there is no concurrent
  // launch to guard against (M3) — concurrency would need its own mutex here.
  async function ensureBrowser(): Promise<BrowserContext> {
    if (context) return context;
    const { chromium } = await import("playwright-core");
    browser = await launchBrowserChain(chromium, {
      headless: !opts.headed,
      ...(opts.headed ? {} : { args: [...ui.HEADLESS_WEBGL_ARGS] }),
    });
    context = await newContext(browser);
    return context;
  }

  /**
   * Run one browser-bound operation under abort protection (the MUTEX, C2/C3).
   *
   * While `fn` runs we:
   *  - record it as `currentAttempt` so `close()` (or a second abort) can await
   *    its settle before tearing the browser down — close-vs-in-flight is safe;
   *  - register an abort listener that tears the context/browser down
   *    (`resetContext`), which rejects any in-flight Playwright wait inside `fn`
   *    PROMPTLY (the slow editor-load / download waits would otherwise run on).
   *
   * On abort the torn-down wait surfaces a "Target closed"-style error; because
   * `signal.aborted` is set we rethrow a {@link CancelledError} instead. We map
   * to a cancel ONLY when the signal actually aborted, so a genuine browser
   * crash is never silently reclassified as a user cancel.
   */
  async function runGuarded<T>(
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) throw new CancelledError();

    let onAbort: (() => void) | undefined;
    const run = (async () => {
      if (signal) {
        onAbort = () => {
          // Tear the browser down so in-flight waits reject; ignore its result
          // (resetContext never throws). The next file relaunches from scratch.
          void resetContext();
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      try {
        return await fn();
      } catch (err) {
        // An abort that tore the context down manifests as a "closed" error —
        // surface it as a cancellation (only when the signal really aborted).
        if (signal?.aborted) throw new CancelledError();
        throw err;
      } finally {
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      }
    })();

    currentAttempt = run;
    try {
      return await run;
    } finally {
      // Only clear if no later attempt replaced it (serial caller → it won't).
      if (currentAttempt === run) currentAttempt = null;
    }
  }

  async function ensureReady(signal?: AbortSignal): Promise<void> {
    if (ready) return;
    await runGuarded(signal, async () => {
      const ctx = await ensureBrowser();
      const probe = await ctx.newPage();
      try {
        await probe.goto(ui.RECENT_FILES_URL, {
          waitUntil: "domcontentloaded",
          timeout: ui.GOTO_TIMEOUT_MS,
        });
        if (isAuthBounce(pathnameOf(probe.url()))) {
          throw new FigAuthError();
        }
      } finally {
        await probe.close().catch(() => {});
      }
    });
    ready = true;
  }

  /** Open a FRESH page (closing any previous one first) — see M2 on newPage. */
  async function freshPage(): Promise<Page> {
    if (page && !page.isClosed()) {
      await page.close().catch(() => {});
    }
    const ctx = await ensureBrowser();
    page = await ctx.newPage();
    return page;
  }

  /**
   * Perform one download attempt on `p`. Throws FigAuthError on an auth bounce,
   * or a generic Error on any other failure. On success renames the part file
   * over `destPath` and returns the byte count.
   */
  async function attempt(
    p: Page,
    fileKey: string,
    destPath: string,
  ): Promise<{ bytes: number }> {
    // Navigate to the editor.
    await p.goto(ui.editorUrl(fileKey), {
      waitUntil: "domcontentloaded",
      timeout: ui.GOTO_TIMEOUT_MS,
    });
    if (isAuthBounce(pathnameOf(p.url()))) {
      throw new FigAuthError();
    }

    // Wait for the canvas to attach (the heavy editor-load signal), but race it
    // against a fast-fail check for "unsupported browser / no WebGL" banners.
    // If Figma renders such a banner (common in headless environments without a
    // real GPU), we surface a clear error immediately rather than burning the
    // entire canvasTimeout. If the banner poll itself times out that is just a
    // no-op — only the canvas timeout matters for forward progress.
    //
    // Neither stray promise is allowed to produce an unhandled rejection:
    //  - the loser of the race has .catch(() => {}) attached;
    //  - a try/finally cleans up any remaining listener (Playwright handles it).
    const canvasPromise = p.waitForSelector(ui.CANVAS_SELECTOR, {
      state: "attached",
      timeout: canvasTimeoutMs,
    });

    // Poll the page body for an unsupported-browser/no-GPU error banner.
    // No timeout of its own: we use the same canvasTimeout budget implicitly
    // via Promise.race — if the canvas wins first we just ignore this poll.
    const unsupportedBrowserPromise = p.waitForFunction(
      (reStr: string) => {
        const re = new RegExp(reStr, "i");
        return (
          (
            globalThis as unknown as {
              document: { body?: { innerText?: string } };
            }
          ).document.body?.innerText !== undefined &&
          re.test(
            (
              globalThis as unknown as {
                document: { body: { innerText: string } };
              }
            ).document.body.innerText,
          )
        );
      },
      ui.UNSUPPORTED_BROWSER_TEXT_RE.source,
      { timeout: 0 }, // no independent timeout — just runs until canvas wins
    );

    // Race: canvas attach wins → proceed normally; unsupported-browser wins →
    // throw a clear error; canvas times out → augment with HEADLESS_HINT.
    // The losing promise gets .catch(() => {}) to suppress unhandled rejections.
    let canvasWon = false;
    try {
      const winner = await Promise.race([
        canvasPromise.then((v) => ({ tag: "canvas" as const, value: v })),
        unsupportedBrowserPromise.then((v) => ({
          tag: "unsupported" as const,
          value: v,
        })),
      ]);
      canvasWon = winner.tag === "canvas";
      if (!canvasWon) {
        // unsupported-browser banner detected — fast-fail with a clear message.
        canvasPromise.catch(() => {});
        throw new Error(
          "figma editor reports an unsupported/GPU-less environment — retry with --headed",
        );
      }
      // Canvas won — suppress any pending unsupported-browser poll rejection.
      unsupportedBrowserPromise.catch(() => {});
    } catch (raceErr) {
      if (!canvasWon) {
        // Always silence the other promise on any exit path.
        canvasPromise.catch(() => {});
        unsupportedBrowserPromise.catch(() => {});
      }
      // If the canvas wait timed out, augment with HEADLESS_HINT.
      if (
        raceErr instanceof Error &&
        raceErr.name === "TimeoutError" &&
        raceErr.message.includes(ui.CANVAS_SELECTOR)
      ) {
        throw new Error(`${raceErr.message} — ${ui.HEADLESS_HINT}`);
      }
      throw raceErr;
    }

    // Wait for the title to stop being the loading sentinel. Non-fatal: a slow
    // title shouldn't block the download attempt, so a timeout only warns.
    // The callback runs in the BROWSER; this tsconfig has no DOM lib, so reach
    // the page's document via globalThis with a narrow local cast.
    try {
      await p.waitForFunction(
        (loading) => {
          const title = (
            globalThis as unknown as { document: { title: string } }
          ).document.title;
          return title !== loading && title.length > 0;
        },
        ui.LOADING_TITLE,
        { timeout: ui.TITLE_TIMEOUT_MS },
      );
    } catch {
      detail(
        `fig: editor title did not settle within ${
          ui.TITLE_TIMEOUT_MS / 1000
        }s for ${fileKey} — proceeding anyway`,
      );
    }

    // Let the app settle (menus/commands register).
    await p.waitForTimeout(ui.SETTLE_TIMEOUT_MS);

    // ARM the download listener BEFORE issuing the keystrokes, so a fast
    // download can't fire before we're listening. The wait is bounded by the
    // download timeout (the larger of the floor and --fig-timeout — M5).
    const downloadPromise = p.waitForEvent("download", {
      timeout: downloadTimeoutMs,
    });

    // Quick actions → type the query → settle → Enter.
    await p.keyboard.press(ui.QUICK_ACTIONS_KEYSTROKE);
    await p.keyboard.type(ui.SAVE_LOCAL_COPY_QUERY, {
      delay: ui.TYPE_DELAY_MS,
    });
    await p.waitForTimeout(ui.POST_TYPE_SETTLE_MS);
    await p.keyboard.press("Enter");

    // A download-event timeout has two likely causes (org export-block or a
    // large/slow file) — surface BOTH plus --fig-timeout instead of Playwright's
    // bare "Timeout exceeded" (FIG7). Playwright names timeouts "TimeoutError".
    let download: Awaited<typeof downloadPromise>;
    try {
      download = await downloadPromise;
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") {
        throw new Error(
          ui.figDownloadTimeoutMessage(fileKey, downloadTimeoutMs),
        );
      }
      throw err;
    }

    // Save to a sweepable part file, then verify before the final rename. Any
    // verification failure unlinks the part file (so a retry/next run doesn't
    // inherit a bad partial — sweepPartFiles is the backstop for crashes).
    const partPath = partFilePath(destPath);
    await download.saveAs(partPath);
    try {
      const failure = await download.failure();
      if (failure !== null) {
        throw new Error(`fig download failed: ${failure}`);
      }

      const { stat } = await import("node:fs/promises");
      const size = (await stat(partPath)).size;

      // Verify the bytes (size floor + HTML/JSON sniff + soft magic) via the
      // pure helper so the policy lives in one testable place (FIG8).
      const fh = await readFile(partPath);
      detail(`fig: ${fileKey} first 8 bytes: ${hexPreview(fh, 8)}`);
      const verdict = ui.verifyFigBytes(fh, size);
      if (!verdict.ok) throw new Error(verdict.error);
      if (verdict.softWarning) detail(`fig: ${fileKey} ${verdict.softWarning}`);

      await rename(partPath, destPath);
      return { bytes: size };
    } catch (err) {
      const { unlink } = await import("node:fs/promises");
      await unlink(partPath).catch(() => {});
      throw err;
    }
  }

  /** Drop the cached context/browser so the next file relaunches from scratch. */
  async function resetContext(): Promise<void> {
    const c = context;
    const b = browser;
    context = undefined;
    browser = undefined;
    page = undefined;
    ready = false;
    if (c) await c.close().catch(() => {});
    if (b) await b.close().catch(() => {});
  }

  async function downloadFig(
    fileKey: string,
    destPath: string,
    signal?: AbortSignal,
  ): Promise<{ bytes: number }> {
    await ensureReady(signal);

    // First attempt on a FRESH page (M2: a new page per file, so editor DOM /
    // event listeners can't accumulate across files). The guard makes an abort
    // tear the attempt down promptly and surface a CancelledError.
    try {
      return await runGuarded(signal, async () => {
        const p = await freshPage();
        return attempt(p, fileKey, destPath);
      });
    } catch (firstErr) {
      // Cancellation and auth failures are fatal — never retried here (the lane
      // fails fast on auth; an abort must stop, not retry).
      if (firstErr instanceof CancelledError) throw firstErr;
      if (firstErr instanceof FigAuthError) throw firstErr;

      // RETRY ONCE on another FRESH page (freshPage closes the stale one first).
      try {
        return await runGuarded(signal, async () => {
          const fresh = await freshPage();
          return attempt(fresh, fileKey, destPath);
        });
      } catch (retryErr) {
        if (retryErr instanceof CancelledError) throw retryErr;
        if (retryErr instanceof FigAuthError) throw retryErr;
        // Retry also failed: tear the context down so the NEXT file relaunches,
        // then surface the error.
        await resetContext();
        throw retryErr;
      }
    }
  }

  async function close(): Promise<void> {
    // Wait for any in-flight attempt to settle before tearing down, so close()
    // can't race a live attempt (C3). The attempt has its own catch, so awaiting
    // it here never throws into close().
    if (currentAttempt) await currentAttempt.catch(() => {});
    await resetContext();
  }

  return { ensureReady, downloadFig, close };
}
