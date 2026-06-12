/**
 * Every Figma-web-app-specific constant lives HERE — URLs, keystrokes, the
 * quick-actions query text, load signals, timeouts, and the headless WebGL
 * launch args. The rest of the fig/* code references these symbols so that when
 * Figma changes its web UI there is exactly one place to update.
 *
 * // Verified against figma.com web app 2026-06-11 — update here when Figma's UI changes.
 *
 * Why this approach at all: Figma's REST API cannot export a `.fig` binary. The
 * only supported way to obtain the true file is the web app's "Save local copy"
 * action. We automate it with a real browser (system Chrome via Playwright),
 * driving the quick-actions launcher (Cmd/Ctrl+/) to invoke that menu item and
 * capturing the resulting download.
 */

/** The login page. A bounced/unauthenticated session lands on /login or /signup. */
export const LOGIN_URL = "https://www.figma.com/login";

/**
 * A cheap authenticated probe: the recent-files view. When the session is NOT
 * authenticated, Figma redirects this to /login (the pathname check is how both
 * ensureReady and the login probe detect a missing/expired session).
 */
export const RECENT_FILES_URL = "https://www.figma.com/files/recent";

/** Build the editor URL for a file key. The design editor hosts the canvas + quick actions. */
export function editorUrl(fileKey: string): string {
  return `https://www.figma.com/design/${fileKey}`;
}

/**
 * Quick-actions launcher keystroke. `ControlOrMeta` resolves to Cmd on macOS and
 * Ctrl elsewhere — Playwright maps it per-platform.
 */
export const QUICK_ACTIONS_KEYSTROKE = "ControlOrMeta+/";

/**
 * The text typed into quick actions to surface the "Save local copy…" command.
 * Lower-case; the launcher matches case-insensitively. Selecting the top result
 * (Enter) triggers the .fig download.
 */
export const SAVE_LOCAL_COPY_QUERY = "save local copy";

/** Per-character delay when typing the query, so the launcher's async filter keeps up (ms). */
export const TYPE_DELAY_MS = 50;

/** After typing the query, wait this long for the results list to settle before Enter (ms). */
export const POST_TYPE_SETTLE_MS = 800;

/**
 * Editor-load signals.
 *  - CANVAS_SELECTOR: the editor mounts a <canvas>; its presence means the app
 *    shell + WebGL surface are up.
 *  - A loaded editor sets document.title to the file name; while loading it is
 *    just "Figma". We wait for the title to differ from this sentinel.
 */
export const CANVAS_SELECTOR = "canvas";
export const LOADING_TITLE = "Figma";

/**
 * Timeouts (ms). CANVAS_TIMEOUT_DEFAULT_MS is the baseline wait for the canvas
 * to attach; the --fig-timeout flag overrides it (in seconds). The others are
 * fixed. DOWNLOAD_TIMEOUT covers the gap between issuing the quick-action and
 * the browser firing the download event (large files take a while to serialize).
 */
export const GOTO_TIMEOUT_MS = 60_000;
export const CANVAS_TIMEOUT_DEFAULT_MS = 120_000;
export const TITLE_TIMEOUT_MS = 30_000;
export const SETTLE_TIMEOUT_MS = 5_000;
export const DOWNLOAD_TIMEOUT_MS = 180_000;
export const LOGIN_TIMEOUT_MS = 300_000;

/** BCP-47 locale forced on the browser context so the quick-actions query text matches. */
export const FIGMA_LOCALE = "en-US";

/**
 * Chromium launch args needed for the editor's WebGL canvas to initialise under
 * headless (no GPU). SwiftShader is a software GL implementation; the unsafe
 * flag opts into it for WebGL2 contexts. Only passed when running headless.
 */
export const HEADLESS_WEBGL_ARGS: readonly string[] = [
  "--use-angle=swiftshader",
  "--enable-unsafe-swiftshader",
] as const;

/**
 * Known leading magic bytes for real `.fig` files. Two container formats exist:
 *
 *  - "fig-kiwi" (legacy): the Kiwi schema container, ASCII bytes 66 69 67 2d …
 *  - PK\x03\x04 (ZIP): modern "Save local copy" output is a ZIP archive.
 *    Live-verified 2026-06-11: a real account export began `50 4b 03 04 14 00 08 08`.
 *
 * Checked SOFTLY: an unknown magic warns but does not fail the download.
 */
export const KNOWN_FIG_MAGICS: ReadonlyArray<{
  bytes: readonly number[];
  label: string;
}> = [
  {
    // "fig-kiwi" in ASCII: 66 69 67 2d 6b 69 77 69
    bytes: [0x66, 0x69, 0x67, 0x2d, 0x6b, 0x69, 0x77, 0x69],
    label: "fig-kiwi",
  },
  {
    // ZIP local-file header: PK\x03\x04
    bytes: [0x50, 0x4b, 0x03, 0x04],
    label: "PK zip",
  },
] as const;

/** @deprecated Use {@link KNOWN_FIG_MAGICS} — kept for backward compat with existing callers. */
export const FIG_MAGIC = "fig-kiwi";

/**
 * Matches browser/environment banners that the Figma web app renders when WebGL
 * or hardware acceleration is not available. When this text appears in the page
 * body we can fast-fail rather than waiting for the full canvas timeout.
 *
 * // Verified against figma.com web app 2026-06-11 — update here when Figma's UI changes.
 */
export const UNSUPPORTED_BROWSER_TEXT_RE =
  /webgl|webgpu|unsupported browser|graphics acceleration|update your browser/i;

/**
 * Hint appended to a canvas-wait timeout error when running headless. Tells the
 * user both likely causes (GPU absent / file too large) and the fix for each.
 * PURE (no I/O) so it can be embedded in a thrown Error without any async work.
 */
export const HEADLESS_HINT =
  "the Figma editor did not boot — if running headless, retry with --headed " +
  "(the editor may need a real GPU); large files may also need a higher --fig-timeout";

/** Minimum plausible `.fig` size; anything ≤ this is almost certainly an error page. */
export const FIG_MIN_BYTES = 1024;

/**
 * Build the actionable message for a download-event timeout (FIG7). A `.fig`
 * download can stall for TWO very different reasons, and the user needs to know
 * both — plus the flag that extends the wait — rather than seeing Playwright's
 * bare "Timeout exceeded". PURE (no I/O) so it is unit-testable.
 *
 *  - The file's org has disabled "Save local copy" / export entirely (an admin
 *    policy): the menu item never fires a download, so we wait the full window.
 *  - A very large file simply takes longer to serialize than the current window.
 */
export function figDownloadTimeoutMessage(
  fileKey: string,
  timeoutMs: number,
): string {
  const secs = Math.round(timeoutMs / 1000);
  return (
    `fig download timed out after ${secs}s for ${fileKey}: no download started. ` +
    "This usually means either the file's organization has disabled exporting / " +
    `"Save local copy" (an admin policy this tool cannot bypass), or the file is ` +
    "large and slow to generate. If it's a large file, raise the wait with " +
    "--fig-timeout <seconds>."
  );
}

/**
 * Verify the first bytes of a saved `.fig` candidate (FIG8). PURE — takes the
 * already-read head bytes + size and returns a verdict, so it can be unit-tested
 * without a browser. The caller turns a `hard` failure into a thrown Error
 * (unlink + retry) and surfaces a `soft` warning via the reporter.
 *
 * Checks, in order:
 *  1. Size floor: ≤ {@link FIG_MIN_BYTES} → hard fail (likely an error page).
 *  2. Leading byte `<` or `{` → hard fail (HTML / JSON error masquerading as a file).
 *  3. Soft magic: bytes match any entry in {@link KNOWN_FIG_MAGICS} → ok, no warning.
 *     Unknown leading bytes → soft warning (kept), message shows hex not ascii.
 */
export function verifyFigBytes(
  head: Uint8Array,
  size: number,
): { ok: true; softWarning?: string } | { ok: false; error: string } {
  if (size <= FIG_MIN_BYTES) {
    return {
      ok: false,
      error: `fig download too small (${size} bytes) — likely an error page, not a file`,
    };
  }
  const firstChar = String.fromCharCode(head[0] ?? 0);
  if (firstChar === "<" || firstChar === "{") {
    return {
      ok: false,
      error: `fig download is not a binary file (starts with "${firstChar}") — got an HTML/JSON error response`,
    };
  }
  // Check against all known magics.
  for (const { bytes } of KNOWN_FIG_MAGICS) {
    let match = true;
    for (let i = 0; i < bytes.length; i++) {
      if ((head[i] ?? -1) !== bytes[i]) {
        match = false;
        break;
      }
    }
    if (match) return { ok: true };
  }
  // Unknown magic — soft warn with hex preview (not lossy ASCII decode).
  const knownLabels = KNOWN_FIG_MAGICS.map((m) => m.label).join(", ");
  const hexPreview = Array.from(head.subarray(0, 4))
    .map((b) => `0x${b.toString(16).padStart(2, "0")}`)
    .join(" ");
  return {
    ok: true,
    softWarning:
      `unexpected leading bytes ${hexPreview} ` +
      `(known: ${knownLabels}) — keeping the file`,
  };
}
