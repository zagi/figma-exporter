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

  it("exposes the soft .fig magic", () => {
    expect(ui.FIG_MAGIC).toBe("fig-kiwi");
  });
});
