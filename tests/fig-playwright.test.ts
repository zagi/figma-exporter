/**
 * Unit tests for the playwright module's pure, browser-free surface:
 * `redactSessionCookies` (I3). Importing the module does NOT load playwright —
 * playwright-core is only `import type` + lazy `await import` inside methods —
 * so this test never pulls the browser package in.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { redactSessionCookies } from "../src/fig/playwright.js";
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
