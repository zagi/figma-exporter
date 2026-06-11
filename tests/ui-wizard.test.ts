/**
 * Unit test for the PURE helper exported by the wizard. The interactive clack
 * flow stays manual (covered by the export e2e); only the echo-line builder is
 * unit-testable.
 */

import { describe, expect, it } from "vitest";
import { describeExportPlan } from "../src/ui/wizard.js";

describe("describeExportPlan", () => {
  it("lists meta, thumbnail, json plus pdf+assets by default", () => {
    expect(describeExportPlan({ pdf: true, assets: true }, "./out")).toBe(
      "Exporting: meta, thumbnail, json, pdf, assets → ./out",
    );
  });

  it("reflects --no-pdf", () => {
    expect(describeExportPlan({ pdf: false, assets: true }, "./out")).toBe(
      "Exporting: meta, thumbnail, json, assets → ./out",
    );
  });

  it("reflects --no-assets", () => {
    expect(describeExportPlan({ pdf: true, assets: false }, "./out")).toBe(
      "Exporting: meta, thumbnail, json, pdf → ./out",
    );
  });

  it("reflects both --no-pdf and --no-assets", () => {
    expect(describeExportPlan({ pdf: false, assets: false }, "/tmp/x")).toBe(
      "Exporting: meta, thumbnail, json → /tmp/x",
    );
  });
});
