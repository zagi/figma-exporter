/**
 * Tests for the meta step (src/steps/meta.ts).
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
import { runMetaStep } from "../src/steps/meta.js";
import type { ExportContext, PlannedFile } from "../src/types.js";
import { makeCtx, plannedFor } from "./helpers/export-context.js";
import { FILE_KEYS, fileMetaFixture } from "./mock-figma/fixtures.js";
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
  dir = await mkdtemp(path.join(tmpdir(), "fe-meta-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function ctx(): ExportContext {
  const api = createApi({
    token: "meta-token-123456",
    baseUrl: mock.baseUrl,
    limiter: createLimiter({ rpm: 6000 }),
  });
  return makeCtx({ api });
}

describe("runMetaStep", () => {
  it("writes valid meta.json and reports its byte size", async () => {
    const file: PlannedFile = plannedFor(
      FILE_KEYS.components,
      "Components",
      dir,
    );
    const { bytes } = await runMetaStep(ctx(), file);

    const raw = await readFile(path.join(dir, "meta.json"), "utf8");
    const parsed = JSON.parse(raw);
    expect(parsed).toEqual(fileMetaFixture);
    expect(bytes).toBe(Buffer.byteLength(raw));
  });
});
