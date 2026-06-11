/**
 * Golden-output tests for the PURE summary-table renderer in src/ui/progress.ts.
 * The clack-based PrettyReporter shell is exercised by the e2e; here we lock the
 * plain-glyph table layout, the only-present-kinds column set, the totals line,
 * and the errors.log pointer line.
 */

import { describe, expect, it, vi } from "vitest";
import type { FileResult, PlannedFile } from "../src/types.js";
import {
  type ClackLike,
  formatDuration,
  formatSummaryTable,
  PlainReporter,
  PrettyReporter,
} from "../src/ui/progress.js";

const MIXED: FileResult[] = [
  {
    key: "k1",
    name: "Components",
    relDir: "Design Systems/Core/Components-abc12345",
    durationMs: 1200,
    artifacts: { meta: "done", thumbnail: "done", json: "done", pdf: "done" },
    errors: [],
  },
  {
    key: "k2",
    name: "Tokens",
    relDir: "Design Systems/Core/Tokens-def67890",
    durationMs: 800,
    artifacts: {
      meta: "fresh",
      thumbnail: "skipped",
      json: "fresh",
      pdf: "fresh",
    },
    errors: [],
  },
  {
    key: "k3",
    name: "Landing",
    relDir: "Direct Files/Landing-aaa11111",
    durationMs: 400,
    artifacts: {
      meta: "done",
      thumbnail: "failed",
      json: "done",
      pdf: "failed",
    },
    errors: [
      { step: "thumbnail", message: "boom" },
      { step: "pdf", message: "boom" },
    ],
  },
];

describe("formatSummaryTable", () => {
  it("renders the golden table for a mixed result set", () => {
    const expected = [
      "file                                     meta  thumbnail  json  pdf",
      "Design Systems/Core/Components-abc12345  ✔     ✔          ✔     ✔  ",
      "Design Systems/Core/Tokens-def67890      ◌     ↷          ◌     ◌  ",
      "Direct Files/Landing-aaa11111            ✔     ✘          ✔     ✘  ",
      "",
      "6 exported, 3 up-to-date, 1 skipped, 2 failed · 2.4s",
      "see errors.log for failure details",
    ].join("\n");
    expect(formatSummaryTable(MIXED)).toBe(expected);
  });

  it("only includes columns for artifact kinds present in the results", () => {
    const table = formatSummaryTable(MIXED);
    // pdf is present; assets/fig are never present in MIXED → no columns.
    expect(table).toContain("pdf");
    expect(table).not.toContain("assets");
    expect(table).not.toContain("fig");
  });

  it("omits the errors.log line when nothing failed", () => {
    const clean: FileResult[] = [
      {
        key: "k1",
        name: "Only",
        relDir: "T/P/Only-00000000",
        durationMs: 500,
        artifacts: { meta: "done", json: "done" },
        errors: [],
      },
    ];
    const table = formatSummaryTable(clean);
    expect(table).not.toContain("errors.log");
    // Two cells are "done" (meta + json) → the totals count cells, not files.
    expect(table).toContain("2 exported, 0 up-to-date, 0 skipped, 0 failed");
    // Columns are exactly the present kinds (meta, json) — no thumbnail column.
    expect(table.split("\n")[0]).toBe("file               meta  json");
  });

  it("renders nothing for an empty result set", () => {
    expect(formatSummaryTable([])).toBe("");
  });
});

describe("formatDuration", () => {
  it.each([
    [0, "0ms"],
    [999, "999ms"],
    [1000, "1.0s"],
    [2400, "2.4s"],
    [59_900, "59.9s"],
    [60_000, "1m 00s"],
    [96_000, "1m 36s"],
    [3_725_000, "62m 05s"],
  ])("%dms → %s", (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// PlainReporter.abort
// ---------------------------------------------------------------------------

describe("PlainReporter.abort", () => {
  it("logs the message to console", () => {
    const lines: string[] = [];
    const spy = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => {
        lines.push(args.join(" "));
      });
    try {
      const r = new PlainReporter();
      r.abort?.("export interrupted");
      expect(lines).toContain("export interrupted");
    } finally {
      spy.mockRestore();
    }
  });

  it("abort with no message still calls console.log", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const r = new PlainReporter();
      r.abort?.();
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// PrettyReporter.abort
// ---------------------------------------------------------------------------

const fakePlanned: PlannedFile = {
  key: "k1",
  name: "F",
  relDir: "r",
  dir: "/d",
  thumbnailUrl: null,
  lastModified: "2026-01-01T00:00:00Z",
  lastModifiedSource: "listing",
  team: null,
  project: null,
};

describe("PrettyReporter.abort", () => {
  it("calls spin.stop when spinner is active", () => {
    const stopped: string[] = [];
    const spinStub = {
      start: () => {},
      stop: (msg: string) => {
        stopped.push(msg);
      },
      message: () => {},
    };
    const clackStub = {
      log: {
        info: () => {},
        error: () => {},
        warn: () => {},
        message: () => {},
      },
      spinner: () => spinStub,
      outro: () => {},
    };
    const r = new PrettyReporter(clackStub as unknown as ClackLike);
    // Activate the spinner by calling fileStart.
    r.fileStart(fakePlanned, 0, 1);
    r.abort?.("export interrupted");
    expect(stopped).toContain("export interrupted");
  });

  it("abort is a no-op when no spinner is active", () => {
    const clackStub = {
      log: {
        info: () => {},
        error: () => {},
        warn: () => {},
        message: () => {},
      },
      spinner: () => ({ start: () => {}, stop: () => {}, message: () => {} }),
      outro: () => {},
    };
    const r = new PrettyReporter(clackStub as unknown as ClackLike);
    expect(() => r.abort?.("msg")).not.toThrow();
  });
});
