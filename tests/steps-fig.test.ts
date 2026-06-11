/**
 * Unit tests for the fig step (src/steps/fig.ts): dest-path naming and the
 * FigAuthError rethrow shape. Uses a FakeFigDownloader — no browser, no
 * playwright.
 */

import { describe, expect, it } from "vitest";
import { FigAuthError, type FigDownloader } from "../src/fig/downloader.js";
import { figFileName, runFigStep } from "../src/steps/fig.js";
import type { ExportContext, PlannedFile } from "../src/types.js";
import { makeCtx, plannedFor } from "./helpers/export-context.js";

/** A downloader that records the (key, dest) it was asked to download. */
function recordingDownloader(
  behavior: "ok" | "auth" | "error" = "ok",
): FigDownloader & { calls: Array<{ key: string; dest: string }> } {
  const calls: Array<{ key: string; dest: string }> = [];
  return {
    calls,
    ensureReady: () => Promise.resolve(),
    downloadFig: (key: string, dest: string) => {
      calls.push({ key, dest });
      if (behavior === "auth") return Promise.reject(new FigAuthError());
      if (behavior === "error") return Promise.reject(new Error("nope"));
      return Promise.resolve({ bytes: 42 });
    },
    close: () => Promise.resolve(),
  };
}

describe("figFileName", () => {
  it("is the sanitized name + .fig", () => {
    expect(figFileName(plannedFor("k1", "My File", "/out"))).toBe(
      "My File.fig",
    );
  });

  it("sanitizes illegal characters in the name", () => {
    expect(figFileName(plannedFor("k1", "a/b:c", "/out"))).toBe("a_b_c.fig");
  });
});

describe("runFigStep — dest path naming", () => {
  it("downloads to {file.dir}/{sanitized}.fig and returns bytes + path", async () => {
    const dl = recordingDownloader("ok");
    const ctx: ExportContext = {
      ...makeCtx({ api: {} as never, opts: { fig: true } }),
      fig: async () => dl,
    };
    const file: PlannedFile = plannedFor("key-1", "Weird/Name", "/out/dir");

    const result = await runFigStep(ctx, file);

    expect(dl.calls).toHaveLength(1);
    expect(dl.calls[0]?.key).toBe("key-1");
    expect(dl.calls[0]?.dest).toBe("/out/dir/Weird_Name.fig");
    expect(result).toEqual({ bytes: 42, path: "Weird_Name.fig" });
  });
});

describe("runFigStep — FigAuthError rethrow shape", () => {
  it("rethrows a FigAuthError unchanged (exitCode 3, names login --browser)", async () => {
    const dl = recordingDownloader("auth");
    const ctx: ExportContext = {
      ...makeCtx({ api: {} as never, opts: { fig: true } }),
      fig: async () => dl,
    };
    const file = plannedFor("key-2", "F", "/out");

    await expect(runFigStep(ctx, file)).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof FigAuthError &&
        (e as FigAuthError).exitCode === 3 &&
        /login --browser/.test((e as FigAuthError).message),
    );
  });

  it("propagates a non-auth error as-is", async () => {
    const dl = recordingDownloader("error");
    const ctx: ExportContext = {
      ...makeCtx({ api: {} as never, opts: { fig: true } }),
      fig: async () => dl,
    };
    const file = plannedFor("key-3", "F", "/out");

    await expect(runFigStep(ctx, file)).rejects.toThrow("nope");
  });
});

describe("runFigStep — missing factory", () => {
  it("throws a wiring error when ctx.fig is undefined", async () => {
    const ctx = makeCtx({ api: {} as never, opts: { fig: true } });
    const file = plannedFor("key-4", "F", "/out");
    await expect(runFigStep(ctx, file)).rejects.toThrow(/not configured/);
  });
});
