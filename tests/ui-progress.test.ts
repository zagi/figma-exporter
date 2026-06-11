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
  estimateRun,
  formatDuration,
  formatSummaryTable,
  PlainReporter,
  PrettyReporter,
  truncateMiddle,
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
      "✔ done · ◌ fresh · ↷ skipped · ✘ failed",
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

  it("uses wall-clock duration for the totals line when wallMs is supplied", () => {
    // The per-file durations sum to 2.4s; wallMs overrides that with 1.5s.
    const table = formatSummaryTable(MIXED, { wallMs: 1500 });
    expect(table).toContain(
      "6 exported, 3 up-to-date, 1 skipped, 2 failed · 1.5s",
    );
    // The summed-duration figure must NOT appear.
    expect(table).not.toContain("· 2.4s");
  });

  it("falls back to summed per-file durations when wallMs is absent", () => {
    const table = formatSummaryTable(MIXED);
    expect(table).toContain("· 2.4s");
  });

  it("includes the glyph legend line above the totals", () => {
    const table = formatSummaryTable(MIXED);
    const lines = table.split("\n");
    const legendIdx = lines.indexOf("✔ done · ◌ fresh · ↷ skipped · ✘ failed");
    expect(legendIdx).toBeGreaterThan(0);
    // Totals line immediately follows the legend.
    expect(lines[legendIdx + 1]).toContain("exported,");
  });

  it("middle-ellipsises long file labels and keeps the column bounded", () => {
    const longDir =
      "Acme Design Org / Product Platform Library / " +
      "Mobile-Navigation-Redesign-2026-Final-v3-f1a2b3c4d5e6f7";
    const results: FileResult[] = [
      {
        key: "k",
        name: "x",
        relDir: longDir,
        durationMs: 100,
        artifacts: { meta: "done" },
        errors: [],
      },
    ];
    const table = formatSummaryTable(results);
    const dataRow = table.split("\n")[1] ?? "";
    const label = dataRow.split("  ")[0] ?? "";
    // The label is ellipsised and capped at 60 chars; the full name does not appear.
    expect(label).toContain("…");
    expect(label.length).toBeLessThanOrEqual(60);
    expect(table).not.toContain(longDir);
    // Both ends survive (team prefix + the -<hash> suffix).
    expect(label.startsWith("Acme Design Org")).toBe(true);
    expect(label).toContain("f1a2b3c4d5e6f7");
  });
});

describe("truncateMiddle", () => {
  it("returns the input unchanged when within the cap", () => {
    expect(truncateMiddle("short", 60)).toBe("short");
    expect(truncateMiddle("exactly-ten", 11)).toBe("exactly-ten");
  });

  it("ellipsises the middle and never exceeds the cap", () => {
    const s = "abcdefghijklmnopqrstuvwxyz";
    const out = truncateMiddle(s, 11);
    expect(out.length).toBe(11);
    expect(out).toContain("…");
    expect(out.startsWith("abcde")).toBe(true);
    expect(out.endsWith("vwxyz")).toBe(true);
  });

  it("keeps both ends identifiable for a team/project/key label", () => {
    const s = "TeamName / ProjectName / File-Name-deadbeefcafef00d";
    const out = truncateMiddle(s, 30);
    expect(out.length).toBeLessThanOrEqual(30);
    expect(out.startsWith("TeamName")).toBe(true);
    expect(out.endsWith("deadbeefcafef00d".slice(-3))).toBe(true);
  });

  it("degrades to a head slice for absurdly small caps", () => {
    expect(truncateMiddle("abcdef", 1)).toBe("a");
    expect(truncateMiddle("abcdef", 3)).toBe("ab…");
  });
});

describe("estimateRun", () => {
  const baseOpts = {
    rpm: 10,
    fig: false,
    meta: true,
    thumbnail: true,
    json: true,
    pdf: true,
    assets: true,
  };

  it("counts 4 rate-limited calls/file (meta+json+pdf+assets), not thumbnail", () => {
    // 3 files × 4 calls = 12 calls at 10/min = 1.2 min.
    const s = estimateRun(3, baseOpts);
    expect(s).toBe("~12 API calls at 10/min ≈ 1.2 min");
  });

  it("excludes disabled kinds from the call count", () => {
    // Only meta + json enabled → 2 calls/file × 2 files = 4 at 10/min → <1 min.
    const s = estimateRun(2, {
      ...baseOpts,
      pdf: false,
      assets: false,
    });
    expect(s).toBe("~4 API calls at 10/min ≈ <1 min");
  });

  it("appends a browser-work estimate when fig is on (~75s/file)", () => {
    // 4 files × 75s = 300s = 5 min browser work; API: 4×4=16 at 10/min = 1.6 min.
    const s = estimateRun(4, { ...baseOpts, fig: true });
    expect(s).toContain("~16 API calls at 10/min ≈ 1.6 min");
    expect(s).toContain("~75s/file browser work ≈ 5.0 min");
  });

  it("singularises 'call' for exactly one API call", () => {
    // 1 file, only meta enabled → 1 call.
    const s = estimateRun(1, {
      rpm: 10,
      fig: false,
      meta: true,
      thumbnail: false,
      json: false,
      pdf: false,
      assets: false,
    });
    expect(s).toBe("~1 API call at 10/min ≈ <1 min");
  });

  it("rounds large minute counts to whole numbers", () => {
    // 200 files × 4 calls = 800 at 10/min = 80 min.
    const s = estimateRun(200, baseOpts);
    expect(s).toBe("~800 API calls at 10/min ≈ 80 min");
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
