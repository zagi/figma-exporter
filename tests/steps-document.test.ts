/**
 * Tests for the document (json) step (src/steps/document.ts).
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { createApi } from "../src/api/client.js";
import { createLimiter } from "../src/api/limiter.js";
import { runDocumentStep } from "../src/steps/document.js";
import type { ExportContext, PlannedFile } from "../src/types.js";
import { PART_SUFFIX_PATTERN } from "../src/util/fs.js";
import { makeCtx, plannedFor } from "./helpers/export-context.js";
import { FILE_KEYS, fileFullFixture } from "./mock-figma/fixtures.js";
import { type MockFigma, startMockFigma } from "./mock-figma/server.js";

let mock: MockFigma;
let dir: string;

beforeAll(async () => {
  mock = await startMockFigma();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(async () => {
  mock.faults.reset();
  for (const k of Object.keys(mock.hits)) delete mock.hits[k];
  for (const k of Object.keys(mock.records)) delete mock.records[k];
  dir = await mkdtemp(path.join(tmpdir(), "fe-doc-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function ctx(): ExportContext {
  const api = createApi({
    token: "doc-token-123456",
    baseUrl: mock.baseUrl,
    limiter: createLimiter({ rpm: 6000 }),
  });
  return makeCtx({ api });
}

function file(): PlannedFile {
  return plannedFor(FILE_KEYS.components, "Components", dir);
}

describe("runDocumentStep", () => {
  it("streams the document body byte-for-byte to document.json", async () => {
    const { bytes } = await runDocumentStep(ctx(), file());
    const raw = await readFile(path.join(dir, "document.json"), "utf8");
    // The mock serves the full fixture JSON-stringified (no pretty-print).
    expect(raw).toBe(JSON.stringify(fileFullFixture));
    expect(bytes).toBe(Buffer.byteLength(raw));
    expect(mock.hits.file).toBe(1);
  });

  it("retries the whole getFileResponse on a mid-body cut, then succeeds", async () => {
    // First TWO attempts cut mid-body; the third is clean (3-attempt cap).
    mock.faults.cutMidBodyTimes("file", 2);
    const { bytes } = await runDocumentStep(ctx(), file());
    const raw = await readFile(path.join(dir, "document.json"), "utf8");
    expect(raw).toBe(JSON.stringify(fileFullFixture));
    expect(bytes).toBeGreaterThan(0);
    // 2 failed body streams + 1 success = 3 hits on the file route.
    expect(mock.hits.file).toBe(3);
    // No temp residue.
    const { readdir } = await import("node:fs/promises");
    expect(
      (await readdir(dir)).filter((e) => PART_SUFFIX_PATTERN.test(e)),
    ).toHaveLength(0);
  });

  it("gives up after 3 attempts when the body keeps cutting", async () => {
    mock.faults.cutMidBodyTimes("file", 3);
    await expect(runDocumentStep(ctx(), file())).rejects.toBeDefined();
    expect(mock.hits.file).toBe(3);
    const { readdir } = await import("node:fs/promises");
    expect(
      (await readdir(dir)).filter((e) => PART_SUFFIX_PATTERN.test(e)),
    ).toHaveLength(0);
  });
});
