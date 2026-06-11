/**
 * Headed browser login for the `.fig` download path.
 *
 * Opens a REAL, visible browser window at figma.com's login page, lets the user
 * complete the full sign-in (including SSO / 2FA) by hand, then persists the
 * resulting authenticated session (cookies + local storage) to the session file
 * so later `--fig` runs can download files headlessly without any credentials in
 * our config.
 *
 * playwright-core is imported LAZILY here too (never at module top-level), and
 * the launch chain is shared with the downloader via {@link launchBrowserChain}.
 * The session file is written with mode 0600 — it carries live auth cookies.
 */

import { chmod, rename, unlink } from "node:fs/promises";
import type { Browser, BrowserContext } from "playwright-core";
import { CliError } from "../util/errors.js";
import { partFilePath } from "../util/fs.js";
import * as ui from "./figma-ui.js";
import { launchBrowserChain, redactSessionCookies } from "./playwright.js";

export interface BrowserLoginOptions {
  /** Absolute path the authenticated storageState is written to. */
  sessionPath: string;
}

/**
 * Drive an interactive, headed figma.com login and save the session.
 *
 * Steps: launch headed → goto /login → tell the user to finish signing in →
 * wait (up to 5 min) for the URL to leave /login and /signup → PROBE the
 * recent-files page; if that bounces back to /login the login didn't actually
 * take (CliError) → otherwise write storageState (chmod 0600) and report success.
 *
 * Throws CliError(2) when no browser is available (via the launch chain) or when
 * login could not be detected/verified.
 */
export async function runBrowserLogin(
  opts: BrowserLoginOptions,
): Promise<void> {
  const { chromium } = await import("playwright-core");

  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  try {
    // ALWAYS headed — the whole point is for the human to sign in.
    browser = await launchBrowserChain(chromium, { headless: false });
    context = await browser.newContext({ locale: ui.FIGMA_LOCALE });
    const page = await context.newPage();

    await page.goto(ui.LOGIN_URL, {
      waitUntil: "domcontentloaded",
      timeout: ui.GOTO_TIMEOUT_MS,
    });

    console.log(
      "Complete the login (incl. SSO/2FA) in the browser window… " +
        "this window will close automatically once you're signed in.",
    );

    // Wait until we navigate away from the login/signup pages.
    await page.waitForURL((url) => !isAuthBounce(url.pathname), {
      timeout: ui.LOGIN_TIMEOUT_MS,
    });

    // PROBE: confirm the session is really authenticated by hitting recent-files.
    await page.goto(ui.RECENT_FILES_URL, {
      waitUntil: "domcontentloaded",
      timeout: ui.GOTO_TIMEOUT_MS,
    });
    if (isAuthBounce(new URL(page.url()).pathname)) {
      throw new CliError(
        "login not detected — the browser bounced back to the sign-in page; please try again",
        3,
      );
    }

    // Persist the authenticated session ATOMICALLY (mirror atomicWriteFile):
    // write to a sibling .part- temp in the SAME dir, chmod 0600 BEFORE the
    // rename, then rename over the final path. This closes the window where the
    // session file briefly exists with default (world-readable) permissions
    // before the chmod lands — the temp is 0600 from the start, and the rename
    // is atomic, so the live-cookie file is never momentarily exposed.
    const tmp = partFilePath(opts.sessionPath);
    try {
      await context.storageState({ path: tmp });
      await chmod(tmp, 0o600);
      await rename(tmp, opts.sessionPath);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }

    // Redact the freshly captured cookie values so they can never leak into a
    // later logged error/URL in this same process (defence-in-depth).
    await redactSessionCookies(opts.sessionPath);

    console.log(`Browser session saved to ${opts.sessionPath}`);
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
}

/** A pathname that indicates we're still on the sign-in flow. */
function isAuthBounce(pathname: string): boolean {
  return pathname.startsWith("/login") || pathname.startsWith("/signup");
}
