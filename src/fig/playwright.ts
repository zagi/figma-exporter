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

import { access, rename } from "node:fs/promises";
import type {
  Browser,
  BrowserContext,
  BrowserType,
  LaunchOptions,
  Page,
} from "playwright-core";
import type { Reporter } from "../types.js";
import { CliError } from "../util/errors.js";
import { partFilePath } from "../util/fs.js";
import type { FigDownloader } from "./downloader.js";
import { FigAuthError } from "./downloader.js";
import * as ui from "./figma-ui.js";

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

  // Cached across the session. `page` is reused across files; a retry opens a
  // fresh page. A hard failure nulls `context`/`browser` so the next file
  // relaunches from scratch.
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  let ready = false;

  /** Best-effort detail line via the reporter (dropped if no reporter wired). */
  function detail(msg: string): void {
    opts.report?.warn(msg);
  }

  /** Build the authenticated context (storageState if the session file exists). */
  async function newContext(b: Browser): Promise<BrowserContext> {
    const hasSession = await pathExists(opts.sessionPath);
    return b.newContext({
      locale: ui.FIGMA_LOCALE,
      acceptDownloads: true,
      ...(hasSession ? { storageState: opts.sessionPath } : {}),
    });
  }

  /** Launch + context if not already cached. */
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

  async function ensureReady(): Promise<void> {
    if (ready) return;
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
    ready = true;
  }

  /** Open (or reuse) the shared page. */
  async function getPage(): Promise<Page> {
    if (page && !page.isClosed()) return page;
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

    // Wait for the canvas to attach (the heavy editor-load signal).
    await p.waitForSelector(ui.CANVAS_SELECTOR, {
      state: "attached",
      timeout: canvasTimeoutMs,
    });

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
    // download can't fire before we're listening.
    const downloadPromise = p.waitForEvent("download", {
      timeout: ui.DOWNLOAD_TIMEOUT_MS,
    });

    // Quick actions → type the query → settle → Enter.
    await p.keyboard.press(ui.QUICK_ACTIONS_KEYSTROKE);
    await p.keyboard.type(ui.SAVE_LOCAL_COPY_QUERY, {
      delay: ui.TYPE_DELAY_MS,
    });
    await p.waitForTimeout(ui.POST_TYPE_SETTLE_MS);
    await p.keyboard.press("Enter");

    const download = await downloadPromise;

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

      const { readFile, stat } = await import("node:fs/promises");
      const size = (await stat(partPath)).size;
      if (size <= 1024) {
        throw new Error(
          `fig download too small (${size} bytes) — likely an error page, not a file`,
        );
      }

      // Sniff the first bytes. An HTML ('<') or JSON ('{') leading byte means
      // the browser saved an error page/response masquerading as a .fig.
      const fh = await readFile(partPath);
      const first8 = hexPreview(fh, 8);
      detail(`fig: ${fileKey} first 8 bytes: ${first8}`);
      const firstChar = fh.subarray(0, 1).toString("latin1");
      if (firstChar === "<" || firstChar === "{") {
        throw new Error(
          `fig download is not a binary file (starts with "${firstChar}") — got an HTML/JSON error response`,
        );
      }

      // SOFT magic check: warn (don't fail) if the bytes aren't fig-kiwi.
      const magic = fh.subarray(0, ui.FIG_MAGIC.length).toString("latin1");
      if (magic !== ui.FIG_MAGIC) {
        detail(
          `fig: ${fileKey} unexpected magic "${magic}" (expected "${ui.FIG_MAGIC}") — keeping anyway`,
        );
      }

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
  ): Promise<{ bytes: number }> {
    await ensureReady();

    // First attempt on the reused page.
    try {
      const p = await getPage();
      return await attempt(p, fileKey, destPath);
    } catch (firstErr) {
      // Auth failures are fatal — never retried here (the lane fails fast).
      if (firstErr instanceof FigAuthError) throw firstErr;

      // RETRY ONCE on a FRESH page. Close the stale page first.
      if (page && !page.isClosed()) {
        await page.close().catch(() => {});
      }
      page = undefined;
      try {
        const fresh = await getPage();
        return await attempt(fresh, fileKey, destPath);
      } catch (retryErr) {
        if (retryErr instanceof FigAuthError) throw retryErr;
        // Retry also failed: tear the context down so the NEXT file relaunches,
        // then surface the error.
        await resetContext();
        throw retryErr;
      }
    }
  }

  async function close(): Promise<void> {
    await resetContext();
  }

  return { ensureReady, downloadFig, close };
}
