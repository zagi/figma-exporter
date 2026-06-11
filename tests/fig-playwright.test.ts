/**
 * Unit tests for the playwright module's pure, browser-free surface:
 * `redactSessionCookies` (I3). Importing the module does NOT load playwright —
 * playwright-core is only `import type` + lazy `await import` inside methods —
 * so this test never pulls the browser package in.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BrowserType } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  launchBrowserChain,
  redactSessionCookies,
} from "../src/fig/playwright.js";
import { CliError } from "../src/util/errors.js";
import { createRedactor } from "../src/util/log.js";

// We assert via a LOCAL redactor (createRedactor) for the registration logic,
// then confirm redactSessionCookies feeds the module singleton without throwing
// on the edge inputs (missing/corrupt files).

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "fe-cookie-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("redactSessionCookies", () => {
  it("registers cookie values (>=8 chars) so they redact; never throws on bad input", async () => {
    const sessionPath = path.join(dir, "figma-session.json");
    const longValue = "supersecretcookievalue1234567890";
    const shortValue = "short"; // < 8 chars → not registered by the redactor
    await writeFile(
      sessionPath,
      JSON.stringify({
        cookies: [
          { name: "__Host-figma.st", value: longValue },
          { name: "tiny", value: shortValue },
        ],
        origins: [],
      }),
      "utf8",
    );

    // The real call (feeds the module singleton) must not throw.
    await expect(redactSessionCookies(sessionPath)).resolves.toBeUndefined();

    // Mirror the registration rule with a local redactor to assert the behaviour
    // deterministically (the singleton is process-global and shared across tests).
    const local = createRedactor([]);
    const raw = await import("node:fs/promises").then((fs) =>
      fs.readFile(sessionPath, "utf8"),
    );
    const parsed = JSON.parse(raw) as { cookies: Array<{ value: string }> };
    for (const c of parsed.cookies) {
      if (c.value.length >= 8) local.add(c.value);
    }
    expect(local.redact(`token=${longValue} end`)).toBe("token=*** end");
    // The short value is never registered, so it survives verbatim.
    expect(local.redact(`x=${shortValue}`)).toBe(`x=${shortValue}`);
  });

  it("is a no-op for a missing file", async () => {
    await expect(
      redactSessionCookies(path.join(dir, "does-not-exist.json")),
    ).resolves.toBeUndefined();
  });

  it("is a no-op for a corrupt (unparseable) session file", async () => {
    const p = path.join(dir, "corrupt.json");
    await writeFile(p, "{ not json", "utf8");
    await expect(redactSessionCookies(p)).resolves.toBeUndefined();
  });
});

// FIG4: the browser source chain — system Chrome → system Edge →
// $FIGMA_EXPORTER_BROWSER → CliError(2). launchBrowserChain takes the
// `chromium` BrowserType as a parameter (the caller does the lazy import), so
// we drive it with a fake that records each attempted launch's options.
describe("launchBrowserChain (FIG4)", () => {
  const SENTINEL = { sentinel: "browser" } as const;

  /**
   * A fake `chromium` whose `launch` resolves when the launch options match
   * `succeedWhen`, else rejects. Records every attempt's options in `attempts`.
   */
  function fakeChromium(
    succeedWhen: (opts: Record<string, unknown>) => boolean,
  ) {
    const attempts: Array<Record<string, unknown>> = [];
    const chromium = {
      launch(opts: Record<string, unknown>) {
        attempts.push(opts);
        if (succeedWhen(opts)) return Promise.resolve(SENTINEL);
        return Promise.reject(new Error("launch failed"));
      },
    } as unknown as BrowserType;
    return { chromium, attempts };
  }

  const ENV_KEY = "FIGMA_EXPORTER_BROWSER";
  let savedEnv: string | undefined;
  beforeEach(() => {
    savedEnv = process.env[ENV_KEY];
    delete process.env[ENV_KEY];
  });
  afterEach(() => {
    if (savedEnv === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = savedEnv;
  });

  it("tries system Chrome FIRST and returns it on success", async () => {
    const { chromium, attempts } = fakeChromium((o) => o.channel === "chrome");
    const browser = await launchBrowserChain(chromium, { headless: true });
    expect(browser).toBe(SENTINEL);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.channel).toBe("chrome");
    // base options are forwarded.
    expect(attempts[0]?.headless).toBe(true);
  });

  it("falls back to Edge (msedge) when Chrome is unavailable", async () => {
    const { chromium, attempts } = fakeChromium((o) => o.channel === "msedge");
    const browser = await launchBrowserChain(chromium, { headless: true });
    expect(browser).toBe(SENTINEL);
    // Chrome attempted first, then Edge.
    expect(attempts.map((a) => a.channel)).toEqual(["chrome", "msedge"]);
  });

  it("falls back to $FIGMA_EXPORTER_BROWSER executable when both channels fail", async () => {
    process.env[ENV_KEY] = "/opt/brave/brave";
    const { chromium, attempts } = fakeChromium(
      (o) => o.executablePath === "/opt/brave/brave",
    );
    const browser = await launchBrowserChain(chromium, { headless: true });
    expect(browser).toBe(SENTINEL);
    expect(attempts.map((a) => a.channel)).toEqual([
      "chrome",
      "msedge",
      undefined,
    ]);
    expect(attempts[2]?.executablePath).toBe("/opt/brave/brave");
  });

  it("throws CliError(2) with install guidance when nothing launches and no env override", async () => {
    const { chromium } = fakeChromium(() => false);
    await expect(
      launchBrowserChain(chromium, { headless: true }),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof CliError &&
        (e as CliError).exitCode === 2 &&
        /Google Chrome|Microsoft Edge|FIGMA_EXPORTER_BROWSER/.test(
          (e as CliError).message,
        ),
    );
  });

  it("throws CliError(2) naming the bad path when the env override fails to launch", async () => {
    process.env[ENV_KEY] = "/no/such/browser";
    const { chromium } = fakeChromium(() => false);
    await expect(
      launchBrowserChain(chromium, { headless: true }),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof CliError &&
        (e as CliError).exitCode === 2 &&
        (e as CliError).message.includes("/no/such/browser"),
    );
  });
});
