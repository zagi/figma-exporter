/**
 * Unit tests for PURE helpers exported by the wizard.
 * The interactive clack flow stays manual (covered by the export e2e).
 */

import { describe, expect, it } from "vitest";
import type { FigmaApi } from "../src/api/client.js";
import { REGISTERED_KINDS } from "../src/core/export-file.js";
import type { WizardDeps } from "../src/ui/wizard.js";
import { describeExportPlan, onboardTeams } from "../src/ui/wizard.js";

describe("describeExportPlan", () => {
  it("lists every REGISTERED_KIND when all (incl. fig) are enabled", () => {
    // REGISTERED_KINDS is ["meta","thumbnail","json","pdf","assets","fig"] as of
    // phase 9. With every kind enabled the echo lists them all, in order.
    const result = describeExportPlan(
      {
        pdf: true,
        assets: true,
        meta: true,
        thumbnail: true,
        json: true,
        fig: true,
      },
      "./out",
    );
    const registeredStr = REGISTERED_KINDS.join(", ");
    expect(result).toBe(`Exporting: ${registeredStr} → ./out`);
    expect(result).toContain("pdf");
    expect(result).toContain("assets");
    expect(result).toContain("fig");
  });

  it("excludes fig when fig is off (default), even though it is registered", () => {
    const result = describeExportPlan(
      { pdf: true, assets: true, meta: true, thumbnail: true, json: true },
      "./out",
    );
    expect(result).not.toContain("fig");
    expect(result).toContain("assets");
  });

  it("excludes assets when assets opt is false", () => {
    const result = describeExportPlan(
      { pdf: true, assets: false, meta: true, thumbnail: true, json: true },
      "./out",
    );
    expect(result).not.toContain("assets");
    expect(result).toContain("pdf");
  });

  it("excludes a REGISTERED_KIND when its opt is false", () => {
    // When meta is disabled, it should not appear even though it is registered.
    const result = describeExportPlan(
      { pdf: false, assets: false, meta: false, thumbnail: true, json: true },
      "./out",
    );
    // meta is registered but disabled → not in output
    expect(result).not.toContain("meta");
    // thumbnail and json are registered and enabled → in output
    expect(result).toContain("thumbnail");
    expect(result).toContain("json");
  });

  it("produces an empty kinds list when all opts are false", () => {
    const result = describeExportPlan(
      {
        pdf: false,
        assets: false,
        meta: false,
        thumbnail: false,
        json: false,
      },
      "./out",
    );
    expect(result).toBe("Exporting:  → ./out");
  });

  it("output directory is preserved verbatim", () => {
    const result = describeExportPlan(
      { pdf: true, assets: true, meta: true, thumbnail: true, json: true },
      "/tmp/custom",
    );
    expect(result).toContain("→ /tmp/custom");
  });
});

// ---------------------------------------------------------------------------
// onboardTeams — bounded loop (max 5 consecutive failures)
// ---------------------------------------------------------------------------

/** Build a minimal WizardDeps stub for onboardTeams tests. */
function makeOnboardDeps(overrides: {
  textAnswers?: string[];
  confirmAnswers?: boolean[];
}): WizardDeps {
  const textQueue = [...(overrides.textAnswers ?? [])];
  const confirmQueue = [...(overrides.confirmAnswers ?? [])];
  const spinStub = { start: () => {}, stop: () => {}, message: () => {} };
  const clack = {
    log: {
      error: () => {},
      warn: () => {},
      info: () => {},
      success: () => {},
      message: () => {},
    },
    note: () => {},
    spinner: () => spinStub,
    text: async ({
      validate,
    }: {
      validate?: (v: string) => string | undefined;
    }): Promise<string | symbol> => {
      const val = textQueue.shift() ?? "12345678901";
      if (validate) {
        const err = validate(val);
        // If the value is invalid, return a cancel symbol so assertNotCancelled
        // throws CancelledError — simulating the user pressing Esc.
        if (err) return Symbol("cancel");
      }
      return val;
    },
    confirm: async (): Promise<boolean | symbol> =>
      confirmQueue.shift() ?? false,
    isCancel: (v: unknown) => typeof v === "symbol",
  };
  return {
    clack: clack as unknown as WizardDeps["clack"],
    createApi: () => {
      throw new Error("not needed");
    },
    teamRefs: [],
    fileRefs: [],
    out: "./figma-export",
    outFromFlag: false,
    zipFromFlag: false,
    zip: false,
  };
}

function makeApiThatAlwaysFails(): FigmaApi {
  return {
    getTeamProjects: () => Promise.reject(new Error("404 not found")),
  } as unknown as FigmaApi;
}

function makeApiThatSucceeds(teamId: string): FigmaApi {
  return {
    getTeamProjects: (id: string) =>
      id === teamId
        ? Promise.resolve({ name: "Good Team", projects: [] })
        : Promise.reject(new Error("404 not found")),
  } as unknown as FigmaApi;
}

describe("onboardTeams — bounded loop (max 5 failures)", () => {
  it("throws CliError exit 2 after 5 consecutive failed access checks", async () => {
    // Provide 5+ valid team-id answers so the text prompt succeeds each time.
    const deps = makeOnboardDeps({
      textAnswers: [
        "12345678901",
        "12345678902",
        "12345678903",
        "12345678904",
        "12345678905",
        "12345678906",
      ],
      confirmAnswers: [],
    });
    const api = makeApiThatAlwaysFails();

    await expect(onboardTeams(deps, api)).rejects.toMatchObject({
      exitCode: 2,
      message: expect.stringMatching(/5 attempts/),
    });
  });

  it("succeeds before the limit when a valid team is entered", async () => {
    const GOOD_ID = "12345678901";
    const deps = makeOnboardDeps({
      textAnswers: [GOOD_ID],
      confirmAnswers: [false, false], // don't add another, don't save
    });
    const api = makeApiThatSucceeds(GOOD_ID);

    const result = await onboardTeams(deps, api);
    expect(result).toContain(GOOD_ID);
  });

  it("two failures then success — succeeds and does not throw", async () => {
    const GOOD_ID = "12345678901";
    let callCount = 0;
    const api = {
      getTeamProjects: (_id: string) => {
        callCount++;
        if (callCount <= 2) return Promise.reject(new Error("not found"));
        return Promise.resolve({ name: "Team", projects: [] });
      },
    } as unknown as FigmaApi;
    const deps = makeOnboardDeps({
      textAnswers: ["99999999999", "88888888888", GOOD_ID],
      confirmAnswers: [false, false],
    });

    const result = await onboardTeams(deps, api);
    expect(result).toContain(GOOD_ID);
  });
});
