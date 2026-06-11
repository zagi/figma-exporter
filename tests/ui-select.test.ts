/**
 * Tests for the PURE builders in src/ui/select.ts: relativeTime and
 * buildGroupedOptions (grouping, ordering, hints). The clack shell
 * (promptScope) stays manual — it's covered by the wizard e2e path.
 */

import { describe, expect, it } from "vitest";
import type {
  DiscoveredFile,
  DiscoveredTeam,
  DiscoveredTree,
} from "../src/types.js";
import { buildGroupedOptions, relativeTime } from "../src/ui/select.js";

// A fixed "now" so every relative-time hint is deterministic.
// 2026-06-11T12:00:00Z.
const NOW = Date.parse("2026-06-11T12:00:00Z");

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MONTH = 30 * DAY;
const YEAR = 365 * DAY;

describe("relativeTime", () => {
  it.each([
    ["just now (<1m)", NOW - 30_000, "just now"],
    ["exactly now", NOW, "just now"],
    ["1 minute", NOW - MIN, "1 minute ago"],
    ["59 minutes", NOW - 59 * MIN, "59 minutes ago"],
    ["1 hour", NOW - HOUR, "1 hour ago"],
    ["5 hours", NOW - 5 * HOUR, "5 hours ago"],
    ["1 day", NOW - DAY, "1 day ago"],
    ["3 days", NOW - 3 * DAY, "3 days ago"],
    ["29 days", NOW - 29 * DAY, "29 days ago"],
    ["1 month", NOW - MONTH, "1 month ago"],
    ["6 months", NOW - 6 * MONTH, "6 months ago"],
    ["1 year", NOW - YEAR, "1 year ago"],
    ["2 years", NOW - 2 * YEAR, "2 years ago"],
  ])("%s", (_desc, then, expected) => {
    expect(relativeTime(new Date(then).toISOString(), NOW)).toBe(expected);
  });

  it("future timestamps degrade to 'just now' (no negative durations)", () => {
    expect(relativeTime(new Date(NOW + DAY).toISOString(), NOW)).toBe(
      "just now",
    );
  });

  it("unparseable input → 'unknown'", () => {
    expect(relativeTime("not-a-date", NOW)).toBe("unknown");
  });
});

// ---------------------------------------------------------------------------
// buildGroupedOptions
// ---------------------------------------------------------------------------

function file(key: string, name: string, daysAgo: number): DiscoveredFile {
  return {
    key,
    name,
    thumbnailUrl: null,
    lastModified: new Date(NOW - daysAgo * DAY).toISOString(),
    lastModifiedSource: "listing",
    team: null,
    project: null,
  };
}

function team(
  id: string,
  name: string,
  projects: DiscoveredTeam["projects"],
): DiscoveredTeam {
  return { id, name, projects };
}

describe("buildGroupedOptions", () => {
  const tree: DiscoveredTree = {
    teams: [
      team("t1", "Design Systems", [
        {
          id: "p1",
          name: "Core Library",
          files: [file("k1", "Components", 3), file("k2", "Tokens", 1)],
        },
        {
          // Empty project — contributes NO group.
          id: "p2",
          name: "Empty Project",
          files: [],
        },
        {
          id: "p3",
          name: "Marketing Site",
          files: [file("k3", "Landing", 30)],
        },
      ]),
      team("t2", "Mobile", [
        { id: "p4", name: "iOS App", files: [file("k4", "Components", 5)] },
      ]),
    ],
    directFiles: [file("k5", "Loose File", 2)],
    warnings: [],
  };

  const built = buildGroupedOptions(tree, NOW);

  it("counts every file across groups", () => {
    expect(built.totalFiles).toBe(5);
  });

  it("labels groups as '{Team} / {Project}', Direct Files last, empties dropped", () => {
    expect(built.groups.map((g) => g.label)).toEqual([
      "Design Systems / Core Library",
      "Design Systems / Marketing Site",
      "Mobile / iOS App",
      "Direct Files",
    ]);
  });

  it("preserves file order within a group and carries value/label", () => {
    const core = built.groups[0];
    expect(core?.files.map((f) => f.value)).toEqual(["k1", "k2"]);
    expect(core?.files.map((f) => f.label)).toEqual(["Components", "Tokens"]);
  });

  it("renders relative-time hints from the fixed now", () => {
    const core = built.groups[0];
    expect(core?.files.map((f) => f.hint)).toEqual(["3 days ago", "1 day ago"]);
    const marketing = built.groups[1];
    expect(marketing?.files[0]?.hint).toBe("1 month ago");
    const direct = built.groups.at(-1);
    expect(direct?.label).toBe("Direct Files");
    expect(direct?.files[0]?.hint).toBe("2 days ago");
  });

  it("omits the Direct Files group when there are no direct files", () => {
    const noDirect = buildGroupedOptions({ ...tree, directFiles: [] }, NOW);
    expect(noDirect.groups.map((g) => g.label)).not.toContain("Direct Files");
    expect(noDirect.totalFiles).toBe(4);
  });

  it("returns no groups for a fully empty tree", () => {
    const empty = buildGroupedOptions(
      { teams: [], directFiles: [], warnings: [] },
      NOW,
    );
    expect(empty.groups).toEqual([]);
    expect(empty.totalFiles).toBe(0);
  });
});
