/**
 * Trivial guard test for the Figma-web-app constants (src/fig/figma-ui.ts).
 * It exists to catch an accidental rename/removal of a constant the downloader
 * and login flow depend on — NOT to assert exact values (those track Figma's UI
 * and live in one place by design).
 */

import { describe, expect, it } from "vitest";
import * as ui from "../src/fig/figma-ui.js";

describe("figma-ui constants", () => {
  it("exposes the URLs and the editor URL builder", () => {
    expect(ui.LOGIN_URL).toMatch(/^https:\/\/www\.figma\.com\/login/);
    expect(ui.RECENT_FILES_URL).toMatch(/^https:\/\/www\.figma\.com\//);
    expect(ui.editorUrl("ABC123")).toBe("https://www.figma.com/design/ABC123");
  });

  it("exposes the quick-actions keystroke and query text", () => {
    expect(ui.QUICK_ACTIONS_KEYSTROKE).toBe("ControlOrMeta+/");
    expect(ui.SAVE_LOCAL_COPY_QUERY).toBe("save local copy");
  });

  it("exposes typing/settle timings", () => {
    expect(ui.TYPE_DELAY_MS).toBe(50);
    expect(ui.POST_TYPE_SETTLE_MS).toBe(800);
  });

  it("exposes editor-load signals", () => {
    expect(ui.CANVAS_SELECTOR).toBe("canvas");
    expect(ui.LOADING_TITLE).toBe("Figma");
  });

  it("exposes all timeouts as positive numbers", () => {
    for (const t of [
      ui.GOTO_TIMEOUT_MS,
      ui.CANVAS_TIMEOUT_DEFAULT_MS,
      ui.TITLE_TIMEOUT_MS,
      ui.SETTLE_TIMEOUT_MS,
      ui.DOWNLOAD_TIMEOUT_MS,
      ui.LOGIN_TIMEOUT_MS,
    ]) {
      expect(typeof t).toBe("number");
      expect(t).toBeGreaterThan(0);
    }
  });

  it("exposes the headless WebGL args and locale", () => {
    expect(ui.HEADLESS_WEBGL_ARGS).toContain("--use-angle=swiftshader");
    expect(ui.HEADLESS_WEBGL_ARGS).toContain("--enable-unsafe-swiftshader");
    expect(ui.FIGMA_LOCALE).toBe("en-US");
  });

  it("exposes KNOWN_FIG_MAGICS with fig-kiwi and PK-zip entries", () => {
    const labels = ui.KNOWN_FIG_MAGICS.map((m) => m.label);
    expect(labels).toContain("fig-kiwi");
    expect(labels).toContain("PK zip");
    expect(ui.KNOWN_FIG_MAGICS.length).toBeGreaterThanOrEqual(2);
  });

  it("retains the deprecated FIG_MAGIC constant as 'fig-kiwi' for backward compat", () => {
    expect(ui.FIG_MAGIC).toBe("fig-kiwi");
  });
});

// UNSUPPORTED_BROWSER_TEXT_RE — fast-fail detector for headless environments
// that lack a real GPU. Verified matches against strings observed in the Figma
// web app (2026-06-11) and a hard negative to guard against false positives.
describe("UNSUPPORTED_BROWSER_TEXT_RE", () => {
  it("matches known unsupported-browser / no-GPU banner texts", () => {
    expect(ui.UNSUPPORTED_BROWSER_TEXT_RE.test("WebGL is not supported")).toBe(
      true,
    );
    expect(
      ui.UNSUPPORTED_BROWSER_TEXT_RE.test(
        "Unsupported browser — please update",
      ),
    ).toBe(true);
    expect(
      ui.UNSUPPORTED_BROWSER_TEXT_RE.test(
        "Enable graphics acceleration in your browser settings",
      ),
    ).toBe(true);
    expect(
      ui.UNSUPPORTED_BROWSER_TEXT_RE.test(
        "Please update your browser to continue",
      ),
    ).toBe(true);
    // WebGPU variant (future-proof).
    expect(ui.UNSUPPORTED_BROWSER_TEXT_RE.test("WebGPU is not available")).toBe(
      true,
    );
  });

  it("does NOT match unrelated page text", () => {
    expect(
      ui.UNSUPPORTED_BROWSER_TEXT_RE.test("canvas painting tutorial"),
    ).toBe(false);
    expect(ui.UNSUPPORTED_BROWSER_TEXT_RE.test("Welcome to Figma")).toBe(false);
    expect(ui.UNSUPPORTED_BROWSER_TEXT_RE.test("Loading design file…")).toBe(
      false,
    );
  });
});

// FIG7: the download-timeout message must name BOTH stall causes (org export
// block AND slow/large file) and the --fig-timeout escape hatch — not a generic
// "Timeout exceeded".
describe("figDownloadTimeoutMessage (FIG7)", () => {
  it("names both causes, the file key, the elapsed seconds, and the flag", () => {
    const msg = ui.figDownloadTimeoutMessage("ABC123", 120_000);
    expect(msg).toContain("ABC123");
    expect(msg).toContain("120s");
    // Cause 1: org/admin export block.
    expect(msg).toMatch(/organization|admin|disabled/i);
    expect(msg).toMatch(/Save local copy|export/i);
    // Cause 2: large/slow file.
    expect(msg).toMatch(/large|slow/i);
    // Escape hatch.
    expect(msg).toContain("--fig-timeout");
  });
});

// FIG8: .fig byte verification — size floor (>1024), HTML/JSON leading-byte
// sniff (hard fail), both known magics pass silently, unknown → soft warn with hex.
describe("verifyFigBytes (FIG8)", () => {
  const big = (lead: number[]): Uint8Array => {
    const buf = new Uint8Array(2048);
    for (let i = 0; i < lead.length; i++) buf[i] = lead[i] as number;
    return buf;
  };
  const figKiwi = (): Uint8Array => {
    const head = [..."fig-kiwi"].map((c) => c.charCodeAt(0));
    return big(head);
  };
  // PK\x03\x04 — ZIP local-file header (live-verified 2026-06-11)
  const pkZip = (): Uint8Array =>
    big([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x08, 0x08]);

  it("rejects a file at/below the 1024-byte floor as too small", () => {
    const r = ui.verifyFigBytes(figKiwi(), 1024);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/too small/);
  });

  it("rejects an HTML error page (leading '<') as not-binary", () => {
    const r = ui.verifyFigBytes(big(["<".charCodeAt(0)]), 5000);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/not a binary file/);
  });

  it("rejects a JSON error body (leading '{') as not-binary", () => {
    const r = ui.verifyFigBytes(big(["{".charCodeAt(0)]), 5000);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/not a binary file/);
  });

  it("accepts real fig-kiwi bytes with NO soft warning", () => {
    const r = ui.verifyFigBytes(figKiwi(), 5000);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.softWarning).toBeUndefined();
  });

  it("accepts PK-zip (0x50 0x4b 0x03 0x04) bytes with NO soft warning", () => {
    // Live-verified 2026-06-11: modern 'Save local copy' .fig is a ZIP archive.
    const r = ui.verifyFigBytes(pkZip(), 5000);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.softWarning).toBeUndefined();
  });

  it("accepts unexpected-magic binary bytes but flags a soft warning with hex preview", () => {
    // Leading byte 0x9a — not '<'/'{', not fig-kiwi, not PK → soft warning, still ok.
    const r = ui.verifyFigBytes(big([0x9a, 0x00, 0x01]), 5000);
    expect(r.ok).toBe(true);
    if (r.ok) {
      // Message must show hex bytes, not a lossy ASCII decode.
      expect(r.softWarning).toMatch(/unexpected leading bytes/);
      expect(r.softWarning).toMatch(/0x9a/);
      // Must mention known format labels.
      expect(r.softWarning).toMatch(/fig-kiwi/);
      expect(r.softWarning).toMatch(/PK zip/);
    }
  });
});
