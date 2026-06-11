/**
 * Tests for buildPlan (src/core/plan.ts) — pure, no I/O.
 *
 * Covers: dedupe by key (team-context wins over a direct ref), the always-on
 * key8 file-dir suffix, team/project disambiguation ONLY on a case-insensitive
 * collision, the "Direct Files/" group, selection filtering, and POSIX relDir.
 */

import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildPlan } from "../src/core/plan.js";
import type { DiscoveredFile, DiscoveredTree } from "../src/types.js";

const OUT = "/tmp/out";

function file(
  key: string,
  name: string,
  extra: Partial<DiscoveredFile> = {},
): DiscoveredFile {
  return {
    key,
    name,
    thumbnailUrl: null,
    lastModified: "2026-01-01T00:00:00Z",
    lastModifiedSource: "listing",
    team: null,
    project: null,
    ...extra,
  };
}

function tree(partial: Partial<DiscoveredTree>): DiscoveredTree {
  return { teams: [], directFiles: [], warnings: [], ...partial };
}

describe("buildPlan — basic layout", () => {
  it("lays out Team/Project/File-key8 with POSIX relDir", () => {
    const t = tree({
      teams: [
        {
          id: "team-1",
          name: "Design Systems",
          projects: [
            {
              id: "proj-1",
              name: "Core Library",
              files: [file("ABCDEFGH1234567890", "Components")],
            },
          ],
        },
      ],
    });

    const plan = buildPlan(t, "all", OUT);
    expect(plan).toHaveLength(1);
    const f = plan[0];
    expect(f?.relDir).toBe("Design Systems/Core Library/Components-ABCDEFGH");
    expect(f?.dir).toBe(
      path.join(OUT, "Design Systems", "Core Library", "Components-ABCDEFGH"),
    );
    // relDir is POSIX even though path.join may use the host separator for dir.
    expect(f?.relDir).not.toContain("\\");
    expect(f?.relDir.split("/")).toHaveLength(3);
  });

  it("file dir ALWAYS carries the 8-char key suffix (deterministic)", () => {
    const t = tree({
      directFiles: [file("KEY1234567890abcdef", "My File")],
    });
    const plan = buildPlan(t, "all", OUT);
    expect(plan[0]?.relDir).toBe("Direct Files/My File-KEY12345");
  });

  it("puts direct files under 'Direct Files/'", () => {
    const t = tree({
      directFiles: [file("DIRECTKEY12345678", "Solo")],
    });
    const plan = buildPlan(t, "all", OUT);
    expect(plan[0]?.relDir.startsWith("Direct Files/")).toBe(true);
  });
});

describe("buildPlan — dedupe", () => {
  it("dedupes a key reachable via team AND direct ref; team context wins", () => {
    const key = "SHARED1234567890ab";
    const t = tree({
      teams: [
        {
          id: "team-1",
          name: "Team A",
          projects: [
            {
              id: "proj-1",
              name: "Proj A",
              files: [file(key, "Shared")],
            },
          ],
        },
      ],
      directFiles: [file(key, "Shared")],
    });

    const plan = buildPlan(t, "all", OUT);
    expect(plan).toHaveLength(1);
    // Team context (encountered first) wins → under Team A/Proj A, not Direct Files.
    expect(plan[0]?.relDir).toBe("Team A/Proj A/Shared-SHARED12");
  });

  it("first occurrence within the tree wins on duplicate keys across projects", () => {
    const key = "DUP1234567890abcde";
    const t = tree({
      teams: [
        {
          id: "team-1",
          name: "T",
          projects: [
            { id: "p1", name: "First", files: [file(key, "X")] },
            { id: "p2", name: "Second", files: [file(key, "X")] },
          ],
        },
      ],
    });
    const plan = buildPlan(t, "all", OUT);
    expect(plan).toHaveLength(1);
    expect(plan[0]?.relDir).toBe("T/First/X-DUP12345");
  });
});

describe("buildPlan — collision disambiguation", () => {
  it("appends -<id> to a team dir only on case-insensitive collision", () => {
    const t = tree({
      teams: [
        {
          id: "team-1",
          name: "Brand",
          projects: [
            { id: "p1", name: "P", files: [file("AAAAAAAAAAAAAAAA1", "f")] },
          ],
        },
        {
          id: "team-2",
          name: "brand", // casefolds to the same as "Brand"
          projects: [
            { id: "p2", name: "P", files: [file("BBBBBBBBBBBBBBBB2", "f")] },
          ],
        },
      ],
    });
    const plan = buildPlan(t, "all", OUT);
    const dirs = plan.map((p) => p.relDir.split("/")[0]);
    // First keeps "Brand"; second is disambiguated with its id.
    expect(dirs[0]).toBe("Brand");
    expect(dirs[1]).toBe("brand-team-2");
  });

  it("appends -<id> to a project dir only on collision within a team", () => {
    const t = tree({
      teams: [
        {
          id: "team-1",
          name: "T",
          projects: [
            { id: "p1", name: "UI", files: [file("AAAAAAAAAAAAAAAA1", "f")] },
            { id: "p2", name: "ui", files: [file("BBBBBBBBBBBBBBBB2", "f")] },
          ],
        },
      ],
    });
    const plan = buildPlan(t, "all", OUT);
    const projDirs = plan.map((p) => p.relDir.split("/")[1]);
    expect(projDirs[0]).toBe("UI");
    expect(projDirs[1]).toBe("ui-p2");
  });

  it("does NOT disambiguate distinct sibling names", () => {
    const t = tree({
      teams: [
        {
          id: "team-1",
          name: "Alpha",
          projects: [
            { id: "p1", name: "One", files: [file("AAAAAAAAAAAAAAAA1", "f")] },
          ],
        },
        {
          id: "team-2",
          name: "Beta",
          projects: [
            { id: "p2", name: "Two", files: [file("BBBBBBBBBBBBBBBB2", "f")] },
          ],
        },
      ],
    });
    const plan = buildPlan(t, "all", OUT);
    expect(plan.map((p) => p.relDir.split("/")[0])).toEqual(["Alpha", "Beta"]);
  });
});

describe("buildPlan — selection", () => {
  it("keeps only selected keys", () => {
    const t = tree({
      directFiles: [
        file("KEEP123456789012", "Keep"),
        file("DROP123456789012", "Drop"),
      ],
    });
    const plan = buildPlan(t, new Set(["KEEP123456789012"]), OUT);
    expect(plan.map((p) => p.key)).toEqual(["KEEP123456789012"]);
  });

  it("'all' keeps every file", () => {
    const t = tree({
      directFiles: [
        file("A12345678901234567", "A"),
        file("B12345678901234567", "B"),
      ],
    });
    const plan = buildPlan(t, "all", OUT);
    expect(plan).toHaveLength(2);
  });
});

describe("buildPlan — sanitization in dir names", () => {
  it("sanitizes file/team/project names but keeps the raw key suffix", () => {
    const t = tree({
      teams: [
        {
          id: "team-1",
          name: "A/B Team",
          projects: [
            {
              id: "p1",
              name: "P:roj",
              files: [file("KEYZ234567890abcd", "Na/me")],
            },
          ],
        },
      ],
    });
    const plan = buildPlan(t, "all", OUT);
    // Forbidden chars replaced with underscore; key8 suffix intact.
    expect(plan[0]?.relDir).toBe("A_B Team/P_roj/Na_me-KEYZ2345");
  });
});
