/**
 * Tests for discoverTree in src/core/discover.ts.
 *
 * Uses the existing mock Figma server and fixtures. The mock already returns
 * 404 for unknown team ids, which exercises the warning + continue path.
 * Direct file key lookups go through /v1/files/:key/meta.
 *
 * Note: the mock fileMeta route returns the same fixture for every key (no
 * per-key 404), so the "all direct-file-keys fail" scenario uses a minimal
 * stub FigmaApi that throws ApiError on getFileMeta.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FigmaApi } from "../src/api/client.js";
import { createApi } from "../src/api/client.js";
import { createLimiter } from "../src/api/limiter.js";
import { discoverTree } from "../src/core/discover.js";
import {
  ApiError,
  CancelledError,
  CliError,
  DiscoveryError,
} from "../src/util/errors.js";
import {
  FILE_KEYS,
  fileMetaFixture,
  projectFilesFixtures,
  TEAM_IDS,
  teamProjectsFixtures,
} from "./mock-figma/fixtures.js";
import { type MockFigma, startMockFigma } from "./mock-figma/server.js";

// ---------------------------------------------------------------------------
// Stub FigmaApi: every method throws; override what you need per test.
// ---------------------------------------------------------------------------
function stubApi(overrides: Partial<FigmaApi>): FigmaApi {
  const noop = () => {
    throw new Error("not implemented in stub");
  };
  return {
    getMe: noop,
    getTeamProjects: noop,
    getProjectFiles: noop,
    getFileResponse: noop,
    getFileShallow: noop,
    getFileMeta: noop,
    renderImages: noop,
    getImageFills: noop,
    ...overrides,
  };
}

let mock: MockFigma;

beforeAll(async () => {
  mock = await startMockFigma();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(() => {
  mock.faults.reset();
  for (const k of Object.keys(mock.hits)) delete mock.hits[k];
  for (const k of Object.keys(mock.records)) delete mock.records[k];
});

/** Fast client pointed at the mock server. */
function fastClient() {
  return createApi({
    token: "test-token-discover",
    baseUrl: mock.baseUrl,
    limiter: createLimiter({ rpm: 6000 }),
  });
}

// ---------------------------------------------------------------------------
// Happy path: 2-team tree
// ---------------------------------------------------------------------------

describe("happy 2-team tree", () => {
  it("returns both teams in input order", async () => {
    const tree = await discoverTree(fastClient(), {
      teamIds: [TEAM_IDS[0], TEAM_IDS[1]],
      fileKeys: [],
    });

    expect(tree.warnings).toHaveLength(0);
    expect(tree.directFiles).toHaveLength(0);
    expect(tree.teams).toHaveLength(2);
    expect(tree.teams[0]?.id).toBe(TEAM_IDS[0]);
    expect(tree.teams[1]?.id).toBe(TEAM_IDS[1]);
  });

  it("team names come from API response", async () => {
    const tree = await discoverTree(fastClient(), {
      teamIds: [TEAM_IDS[0]],
      fileKeys: [],
    });

    const t = tree.teams[0];
    expect(t?.name).toBe(teamProjectsFixtures[TEAM_IDS[0]]?.name);
  });

  it("projects are in API response order", async () => {
    const tree = await discoverTree(fastClient(), {
      teamIds: [TEAM_IDS[0]],
      fileKeys: [],
    });

    const t = tree.teams[0];
    const expectedProjects = teamProjectsFixtures[TEAM_IDS[0]]?.projects ?? [];
    expect(t?.projects.map((p) => p.id)).toEqual(
      expectedProjects.map((p) => p.id),
    );
  });

  it("files within a project are in API response order", async () => {
    const tree = await discoverTree(fastClient(), {
      teamIds: [TEAM_IDS[0]],
      fileKeys: [],
    });

    // proj-1 has two files: components and tokens
    const proj1 = tree.teams[0]?.projects.find((p) => p.id === "proj-1");
    expect(proj1?.files.map((f) => f.key)).toEqual([
      FILE_KEYS.components,
      FILE_KEYS.tokens,
    ]);
  });

  it("thumbnail_url present → preserved in thumbnailUrl", async () => {
    const tree = await discoverTree(fastClient(), {
      teamIds: [TEAM_IDS[0]],
      fileKeys: [],
    });

    const proj1 = tree.teams[0]?.projects.find((p) => p.id === "proj-1");
    const components = proj1?.files.find((f) => f.key === FILE_KEYS.components);
    expect(components?.thumbnailUrl).toBe(
      projectFilesFixtures["proj-1"]?.files.find(
        (f) => f.key === FILE_KEYS.components,
      )?.thumbnail_url,
    );
  });

  it("thumbnail_url absent → thumbnailUrl is null", async () => {
    const tree = await discoverTree(fastClient(), {
      teamIds: [TEAM_IDS[0]],
      fileKeys: [],
    });

    const proj1 = tree.teams[0]?.projects.find((p) => p.id === "proj-1");
    const tokens = proj1?.files.find((f) => f.key === FILE_KEYS.tokens);
    // The tokens fixture has no thumbnail_url
    expect(tokens?.thumbnailUrl).toBeNull();
  });

  it("team and project refs are attached to each file", async () => {
    const tree = await discoverTree(fastClient(), {
      teamIds: [TEAM_IDS[0]],
      fileKeys: [],
    });

    const proj1 = tree.teams[0]?.projects.find((p) => p.id === "proj-1");
    const file = proj1?.files[0];
    expect(file?.team).toEqual({
      id: TEAM_IDS[0],
      name: teamProjectsFixtures[TEAM_IDS[0]]?.name,
    });
    expect(file?.project).toEqual({
      id: "proj-1",
      name: "Core Library",
    });
  });

  it("team-listed files carry lastModifiedSource 'listing'", async () => {
    const tree = await discoverTree(fastClient(), {
      teamIds: [TEAM_IDS[0]],
      fileKeys: [],
    });
    const proj1 = tree.teams[0]?.projects.find((p) => p.id === "proj-1");
    // The project-listing `last_modified` is a DIFFERENT clock from meta's
    // `last_touched_at`, so the source must be recorded for freshness checks.
    expect(proj1?.files.every((f) => f.lastModifiedSource === "listing")).toBe(
      true,
    );
  });
});

// ---------------------------------------------------------------------------
// Failure isolation: one bad team among good ones
// ---------------------------------------------------------------------------

describe("one bad team among good ones", () => {
  it("pushes a warning for the bad team and continues with the good one", async () => {
    const BAD_TEAM = "99999999999"; // not registered in fixtures → 404

    const tree = await discoverTree(fastClient(), {
      teamIds: [BAD_TEAM, TEAM_IDS[0]],
      fileKeys: [],
    });

    // Should have one warning mentioning the bad team
    expect(tree.warnings).toHaveLength(1);
    expect(tree.warnings[0]).toMatch(new RegExp(BAD_TEAM));

    // Good team still processed
    expect(tree.teams).toHaveLength(1);
    expect(tree.teams[0]?.id).toBe(TEAM_IDS[0]);
  });

  it("warning describes the failure reason", async () => {
    const BAD_TEAM = "88888888888";

    const tree = await discoverTree(fastClient(), {
      teamIds: [BAD_TEAM, TEAM_IDS[0]],
      fileKeys: [],
    });

    // The bad team 404s → reason should mention "not found"
    expect(tree.warnings[0]).toMatch(/not found/i);
  });
});

// ---------------------------------------------------------------------------
// Direct file key via /v1/files/:key/meta
// ---------------------------------------------------------------------------

describe("direct file key", () => {
  it("returns the file in directFiles with team/project null", async () => {
    const tree = await discoverTree(fastClient(), {
      teamIds: [],
      fileKeys: [FILE_KEYS.components],
    });

    expect(tree.teams).toHaveLength(0);
    expect(tree.warnings).toHaveLength(0);
    expect(tree.directFiles).toHaveLength(1);

    const f = tree.directFiles[0];
    expect(f?.team).toBeNull();
    expect(f?.project).toBeNull();
  });

  it("uses meta.file.name as the file name", async () => {
    const tree = await discoverTree(fastClient(), {
      teamIds: [],
      fileKeys: [FILE_KEYS.components],
    });

    expect(tree.directFiles[0]?.name).toBe(fileMetaFixture.file.name);
  });

  it("uses meta.file.last_touched_at as lastModified", async () => {
    const tree = await discoverTree(fastClient(), {
      teamIds: [],
      fileKeys: [FILE_KEYS.components],
    });

    expect(tree.directFiles[0]?.lastModified).toBe(
      fileMetaFixture.file.last_touched_at,
    );
  });

  it("direct files carry lastModifiedSource 'meta'", async () => {
    const tree = await discoverTree(fastClient(), {
      teamIds: [],
      fileKeys: [FILE_KEYS.components],
    });
    // Direct refs derive lastModified from the meta clock, not the listing one.
    expect(tree.directFiles[0]?.lastModifiedSource).toBe("meta");
  });

  it("uses meta.file.thumbnail_url as thumbnailUrl", async () => {
    const tree = await discoverTree(fastClient(), {
      teamIds: [],
      fileKeys: [FILE_KEYS.components],
    });

    expect(tree.directFiles[0]?.thumbnailUrl).toBe(
      fileMetaFixture.file.thumbnail_url,
    );
  });

  it("preserves the key as-is", async () => {
    const tree = await discoverTree(fastClient(), {
      teamIds: [],
      fileKeys: [FILE_KEYS.components],
    });

    expect(tree.directFiles[0]?.key).toBe(FILE_KEYS.components);
  });
});

// ---------------------------------------------------------------------------
// All refs fail → CliError
// ---------------------------------------------------------------------------

describe("all refs fail", () => {
  it("throws CliError when the only team is unknown", async () => {
    const BAD_TEAM = "77777777777";

    await expect(
      discoverTree(fastClient(), {
        teamIds: [BAD_TEAM],
        fileKeys: [],
      }),
    ).rejects.toBeInstanceOf(CliError);
  });

  it("CliError exit code is 2", async () => {
    const BAD_TEAM = "66666666666";

    try {
      await discoverTree(fastClient(), {
        teamIds: [BAD_TEAM],
        fileKeys: [],
      });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(2);
    }
  });

  it("DiscoveryError carries warning for the failed team in warnings array", async () => {
    const BAD_TEAM = "55555555555";

    try {
      await discoverTree(fastClient(), {
        teamIds: [BAD_TEAM],
        fileKeys: [],
      });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(DiscoveryError);
      const de = err as DiscoveryError;
      // Short summary message does NOT embed all warnings
      expect(de.message).toMatch(/requested refs yielded no files/);
      // But the warnings array carries the per-team detail
      expect(de.warnings.some((w) => w.includes(BAD_TEAM))).toBe(true);
    }
  });

  it("throws CliError when the only direct file key returns ApiError", async () => {
    // The mock fileMeta route returns a fixture for any key, so we use a stub
    // that always throws ApiError(404) to simulate an unknown / inaccessible file.
    const api = stubApi({
      getFileMeta: () => Promise.reject(new ApiError("not found", 404)),
    });

    await expect(
      discoverTree(api, {
        teamIds: [],
        fileKeys: ["SomeMissingFileKe"],
      }),
    ).rejects.toBeInstanceOf(CliError);
  });
});

// ---------------------------------------------------------------------------
// Empty refs → empty tree, no error
// ---------------------------------------------------------------------------

describe("empty refs", () => {
  it("returns empty tree without throwing", async () => {
    const tree = await discoverTree(fastClient(), {
      teamIds: [],
      fileKeys: [],
    });

    expect(tree.teams).toHaveLength(0);
    expect(tree.directFiles).toHaveLength(0);
    expect(tree.warnings).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Mixed: teams + direct files in one call
// ---------------------------------------------------------------------------

describe("mixed refs", () => {
  it("returns both teams and direct files", async () => {
    const tree = await discoverTree(fastClient(), {
      teamIds: [TEAM_IDS[0]],
      fileKeys: [FILE_KEYS.components],
    });

    expect(tree.teams).toHaveLength(1);
    expect(tree.directFiles).toHaveLength(1);
    expect(tree.warnings).toHaveLength(0);
  });

  it("partial failure: bad team + good file → warning, not CliError", async () => {
    const BAD_TEAM = "44444444444";

    const tree = await discoverTree(fastClient(), {
      teamIds: [BAD_TEAM],
      fileKeys: [FILE_KEYS.components],
    });

    // 1 warning for the bad team
    expect(tree.warnings).toHaveLength(1);
    // direct file still resolved
    expect(tree.directFiles).toHaveLength(1);
    // no throw
  });
});

// ---------------------------------------------------------------------------
// Cancellation propagation
// ---------------------------------------------------------------------------

describe("cancellation propagation", () => {
  it("re-throws AbortError from getTeamProjects instead of swallowing it as a warning", async () => {
    const api = stubApi({
      getTeamProjects: () =>
        Promise.reject(new DOMException("aborted", "AbortError")),
    });

    await expect(
      discoverTree(api, { teamIds: ["12345678901"], fileKeys: [] }),
    ).rejects.toThrow(DOMException);
  });

  it("AbortError from getTeamProjects is NOT treated as a warning", async () => {
    const api = stubApi({
      getTeamProjects: () =>
        Promise.reject(new DOMException("aborted", "AbortError")),
    });

    // It must reject (not resolve with warnings)
    await expect(
      discoverTree(api, { teamIds: ["12345678901"], fileKeys: [] }),
    ).rejects.toBeDefined();
  });

  it("re-throws CancelledError from getFileMeta instead of swallowing it", async () => {
    const api = stubApi({
      getFileMeta: () => Promise.reject(new CancelledError()),
    });

    await expect(
      discoverTree(api, { teamIds: [], fileKeys: ["ABCdef1234567890"] }),
    ).rejects.toBeInstanceOf(CancelledError);
  });

  it("re-throws AbortError from getProjectFiles without adding a warning", async () => {
    // Team loads fine; project fetch aborts
    const api = stubApi({
      getTeamProjects: () =>
        Promise.resolve({
          name: "My Team",
          projects: [{ id: "p1", name: "P1" }],
        }),
      getProjectFiles: () =>
        Promise.reject(new DOMException("aborted", "AbortError")),
    });

    await expect(
      discoverTree(api, { teamIds: ["12345678901"], fileKeys: [] }),
    ).rejects.toThrow(DOMException);
  });
});

// ---------------------------------------------------------------------------
// DiscoveryError: nothing reachable
// ---------------------------------------------------------------------------

describe("DiscoveryError — nothing reachable", () => {
  it("throws DiscoveryError when team ok but all projects fail (ApiError 404)", async () => {
    const api = stubApi({
      getTeamProjects: () =>
        Promise.resolve({
          name: "Team A",
          projects: [
            { id: "proj-x", name: "X" },
            { id: "proj-y", name: "Y" },
          ],
        }),
      getProjectFiles: () => Promise.reject(new ApiError("not found", 404)),
    });

    await expect(
      discoverTree(api, { teamIds: ["12345678901"], fileKeys: [] }),
    ).rejects.toBeInstanceOf(DiscoveryError);
  });

  it("DiscoveryError.warnings contains the per-project failure details", async () => {
    const api = stubApi({
      getTeamProjects: () =>
        Promise.resolve({
          name: "Team A",
          projects: [{ id: "proj-z", name: "Z" }],
        }),
      getProjectFiles: () => Promise.reject(new ApiError("not found", 404)),
    });

    try {
      await discoverTree(api, { teamIds: ["12345678901"], fileKeys: [] });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(DiscoveryError);
      const de = err as DiscoveryError;
      expect(de.warnings.some((w) => w.includes("proj-z"))).toBe(true);
    }
  });

  it("DiscoveryError message is a short summary, not a join of all warnings", async () => {
    const api = stubApi({
      getTeamProjects: () =>
        Promise.resolve({
          name: "Team A",
          projects: [
            { id: "proj-1", name: "P1" },
            { id: "proj-2", name: "P2" },
          ],
        }),
      getProjectFiles: () => Promise.reject(new ApiError("forbidden", 403)),
    });

    try {
      await discoverTree(api, { teamIds: ["12345678901"], fileKeys: [] });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(DiscoveryError);
      // Short summary — should not embed all warning text verbatim
      const msg = (err as DiscoveryError).message;
      expect(msg).toMatch(/requested refs yielded no files/);
      // Must NOT be a joined wall of all warnings
      expect(msg).not.toContain("proj-1");
      expect(msg).not.toContain("proj-2");
    }
  });
});

// ---------------------------------------------------------------------------
// Empty team: informational warning, no throw
// ---------------------------------------------------------------------------

describe("empty team (no projects)", () => {
  it("resolves with an informational warning and empty tree when team has no projects", async () => {
    const api = stubApi({
      getTeamProjects: () =>
        Promise.resolve({ name: "Empty Team", projects: [] }),
    });

    const tree = await discoverTree(api, {
      teamIds: ["12345678901"],
      fileKeys: [],
    });

    // No throw — empty team is not a failure
    expect(tree.teams).toHaveLength(1);
    expect(tree.directFiles).toHaveLength(0);
    // Informational warning present
    expect(tree.warnings).toHaveLength(1);
    expect(tree.warnings[0]).toMatch(/no projects visible/);
  });

  it("does NOT throw DiscoveryError for an empty team (informational warnings excluded from throw condition)", async () => {
    const api = stubApi({
      getTeamProjects: () =>
        Promise.resolve({ name: "Empty Team", projects: [] }),
    });

    // Must resolve, not reject
    await expect(
      discoverTree(api, { teamIds: ["12345678901"], fileKeys: [] }),
    ).resolves.toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// 401 vs 403 phrasing
// ---------------------------------------------------------------------------

describe("reasonOf phrasing for auth errors", () => {
  it("401 ApiError → mentions 'token invalid or expired'", async () => {
    const api = stubApi({
      getTeamProjects: () => Promise.reject(new ApiError("Unauthorized", 401)),
    });

    try {
      await discoverTree(api, {
        teamIds: ["12345678901"],
        fileKeys: [],
      });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(DiscoveryError);
      const de = err as DiscoveryError;
      expect(de.warnings[0]).toMatch(/token invalid or expired/);
    }
  });

  it("403 ApiError → mentions 'forbidden' scope phrasing", async () => {
    const api = stubApi({
      getTeamProjects: () => Promise.reject(new ApiError("Forbidden", 403)),
    });

    try {
      await discoverTree(api, {
        teamIds: ["12345678901"],
        fileKeys: [],
      });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(DiscoveryError);
      const de = err as DiscoveryError;
      expect(de.warnings[0]).toMatch(/forbidden/i);
    }
  });
});
