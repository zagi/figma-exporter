/**
 * Tests for the manifest store (src/core/manifest.ts).
 *
 * Covers the fresh/skip matrix (incl. lastModified provenance mismatch), the
 * beginFile directory-rename path and its collision fallback, corrupt-manifest
 * quarantine + fresh start, and sweepPartFiles.
 */

import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openManifest, sweepPartFiles } from "../src/core/manifest.js";
import type { ManifestDoc, PlannedFile } from "../src/types.js";

let outRoot: string;

beforeEach(async () => {
  outRoot = await mkdtemp(path.join(tmpdir(), "fe-manifest-"));
});
afterEach(async () => {
  await rm(outRoot, { recursive: true, force: true });
});

function planned(
  key: string,
  name: string,
  overrides: Partial<PlannedFile> = {},
): PlannedFile {
  const relDir = overrides.relDir ?? `Dir/${name}-${key.slice(0, 8)}`;
  return {
    key,
    name,
    thumbnailUrl: null,
    lastModified: "2026-01-01T00:00:00Z",
    lastModifiedSource: "listing",
    team: null,
    project: null,
    relDir,
    dir: overrides.dir ?? path.join(outRoot, relDir),
    ...overrides,
  };
}

/** Read the on-disk manifest as a typed doc. */
async function readManifest(): Promise<ManifestDoc> {
  const raw = await readFile(path.join(outRoot, "manifest.json"), "utf8");
  return JSON.parse(raw) as ManifestDoc;
}

describe("openManifest — fresh start + save", () => {
  it("creates a v1 manifest and persists on markDone", async () => {
    const m = await openManifest(outRoot);
    const f = planned("KEY1234567890abcd", "File");
    await mkdir(f.dir, { recursive: true });
    await m.beginFile(f);
    await m.markDone(f.key, "meta", { bytes: 42 });

    const doc = await readManifest();
    expect(doc.manifestVersion).toBe(1);
    expect(doc.files[f.key]?.artifacts.meta?.bytes).toBe(42);
    expect(doc.files[f.key]?.lastModified).toEqual({
      value: "2026-01-01T00:00:00Z",
      source: "listing",
    });
  });
});

describe("isFresh matrix", () => {
  it("not fresh when there is no entry", async () => {
    const m = await openManifest(outRoot);
    const f = planned("KEY1234567890abcd", "File");
    expect(await m.isFresh(f, "meta")).toBe(false);
  });

  it("fresh when entry matches AND the primary artifact exists on disk", async () => {
    const m = await openManifest(outRoot);
    const f = planned("KEY1234567890abcd", "File");
    await mkdir(f.dir, { recursive: true });
    await m.beginFile(f);
    await m.markDone(f.key, "meta", { bytes: 1 });
    await writeFile(path.join(f.dir, "meta.json"), "{}");
    expect(await m.isFresh(f, "meta")).toBe(true);
  });

  it("NOT fresh when the manifest entry exists but the artifact file is missing", async () => {
    const m = await openManifest(outRoot);
    const f = planned("KEY1234567890abcd", "File");
    await mkdir(f.dir, { recursive: true });
    await m.beginFile(f);
    await m.markDone(f.key, "meta", { bytes: 1 });
    // Note: we did NOT write meta.json → resume must re-run.
    expect(await m.isFresh(f, "meta")).toBe(false);
  });

  it("a recorded skip counts as fresh without any file on disk", async () => {
    const m = await openManifest(outRoot);
    const f = planned("KEY1234567890abcd", "File");
    await mkdir(f.dir, { recursive: true });
    await m.beginFile(f);
    await m.markSkipped(f.key, "thumbnail", "no renderable content");
    expect(await m.isFresh(f, "thumbnail")).toBe(true);
  });

  it("NOT fresh when lastModified VALUE differs", async () => {
    const m = await openManifest(outRoot);
    const f = planned("KEY1234567890abcd", "File");
    await mkdir(f.dir, { recursive: true });
    await m.beginFile(f);
    await m.markDone(f.key, "meta", { bytes: 1 });
    await writeFile(path.join(f.dir, "meta.json"), "{}");

    const bumped = planned("KEY1234567890abcd", "File", {
      lastModified: "2026-02-02T00:00:00Z",
    });
    expect(await m.isFresh(bumped, "meta")).toBe(false);
  });

  it("NOT fresh when only the SOURCE differs (same value, listing vs meta)", async () => {
    const m = await openManifest(outRoot);
    const f = planned("KEY1234567890abcd", "File", {
      lastModifiedSource: "listing",
    });
    await mkdir(f.dir, { recursive: true });
    await m.beginFile(f);
    await m.markDone(f.key, "meta", { bytes: 1 });
    await writeFile(path.join(f.dir, "meta.json"), "{}");

    // Same value string but discovered via the meta clock instead.
    const viaMeta = planned("KEY1234567890abcd", "File", {
      lastModifiedSource: "meta",
    });
    expect(await m.isFresh(viaMeta, "meta")).toBe(false);
  });
});

describe("beginFile — lastModified change clears artifacts", () => {
  it("clears prior artifacts when lastModified changes", async () => {
    const m = await openManifest(outRoot);
    const f = planned("KEY1234567890abcd", "File");
    await mkdir(f.dir, { recursive: true });
    await m.beginFile(f);
    await m.markDone(f.key, "meta", { bytes: 1 });

    const bumped = planned("KEY1234567890abcd", "File", {
      lastModified: "2026-09-09T00:00:00Z",
    });
    await m.beginFile(bumped);
    const doc = await readManifest();
    expect(doc.files[f.key]?.artifacts.meta).toBeUndefined();
  });
});

describe("beginFile — directory rename", () => {
  it("moves the old dir to the new dir and preserves artifacts (still fresh)", async () => {
    const m = await openManifest(outRoot);
    const oldFile = planned("KEY1234567890abcd", "Old Name");
    await mkdir(oldFile.dir, { recursive: true });
    await m.beginFile(oldFile);
    await m.markDone(oldFile.key, "meta", { bytes: 1 });
    await writeFile(path.join(oldFile.dir, "meta.json"), "{}");

    // Same key, new display name → new dir (key8 suffix stays the same).
    const renamed = planned("KEY1234567890abcd", "New Name");
    expect(renamed.dir).not.toBe(oldFile.dir);

    const { renamedFrom } = await m.beginFile(renamed);
    expect(renamedFrom).toBe(oldFile.dir);
    // The artifact moved with the directory.
    const moved = await stat(path.join(renamed.dir, "meta.json"));
    expect(moved.isFile()).toBe(true);
    // Old dir is gone.
    await expect(stat(oldFile.dir)).rejects.toThrow();
    // Still fresh (artifacts preserved, lastModified unchanged).
    expect(await m.isFresh(renamed, "meta")).toBe(true);
  });

  it("does NOT rename when the new dir already exists (collision) → orphanedDir returned", async () => {
    const m = await openManifest(outRoot);
    const oldFile = planned("KEY1234567890abcd", "Old Name");
    await mkdir(oldFile.dir, { recursive: true });
    await m.beginFile(oldFile);

    const renamed = planned("KEY1234567890abcd", "New Name");
    // Pre-create the destination so the move is refused.
    await mkdir(renamed.dir, { recursive: true });
    await writeFile(path.join(renamed.dir, "sentinel"), "x");

    const { renamedFrom, orphanedDir } = await m.beginFile(renamed);
    expect(renamedFrom).toBeUndefined();
    expect(orphanedDir).toBe(oldFile.dir);
    // Old dir is left as an orphan (still present).
    const orphan = await stat(oldFile.dir);
    expect(orphan.isDirectory()).toBe(true);
    // Manifest now points at the new dir regardless.
    const doc = await readManifest();
    expect(doc.files[oldFile.key]?.dir).toBe(renamed.dir);
  });

  it("does not throw when the old dir is already gone (nothing to move)", async () => {
    const m = await openManifest(outRoot);
    const oldFile = planned("KEY1234567890abcd", "Old Name");
    // Never create oldFile.dir on disk.
    await m.beginFile(oldFile);

    const renamed = planned("KEY1234567890abcd", "New Name");
    const { renamedFrom } = await m.beginFile(renamed);
    expect(renamedFrom).toBeUndefined();
  });
});

describe("openManifest — corrupt manifest", () => {
  it("quarantines an unparseable manifest and starts fresh", async () => {
    await writeFile(path.join(outRoot, "manifest.json"), "{ not json at all");
    const m = await openManifest(outRoot);
    // Fresh: an arbitrary key is not fresh.
    const f = planned("KEY1234567890abcd", "File");
    expect(await m.isFresh(f, "meta")).toBe(false);

    // A .corrupt-* sibling was created.
    const { readdir } = await import("node:fs/promises");
    const entries = await readdir(outRoot);
    expect(entries.some((e) => e.startsWith("manifest.json.corrupt-"))).toBe(
      true,
    );
  });

  it("quarantines a structurally-wrong manifest (valid JSON, bad shape)", async () => {
    await writeFile(
      path.join(outRoot, "manifest.json"),
      JSON.stringify({ manifestVersion: 99, files: {} }),
    );
    const m = await openManifest(outRoot);
    await m.beginFile(planned("KEY1234567890abcd", "File"));
    const doc = await readManifest();
    expect(doc.manifestVersion).toBe(1);
    const { readdir } = await import("node:fs/promises");
    const entries = await readdir(outRoot);
    expect(entries.some((e) => e.startsWith("manifest.json.corrupt-"))).toBe(
      true,
    );
  });

  it("loads a valid existing manifest without quarantine", async () => {
    const m1 = await openManifest(outRoot);
    const f = planned("KEY1234567890abcd", "File");
    await mkdir(f.dir, { recursive: true });
    await m1.beginFile(f);
    await m1.markDone(f.key, "meta", { bytes: 7 });
    await writeFile(path.join(f.dir, "meta.json"), "{}");

    // Reopen: the prior entry survives and is fresh.
    const m2 = await openManifest(outRoot);
    expect(await m2.isFresh(f, "meta")).toBe(true);
    const { readdir } = await import("node:fs/promises");
    const entries = await readdir(outRoot);
    expect(entries.some((e) => e.startsWith("manifest.json.corrupt-"))).toBe(
      false,
    );
  });
});

describe("sweepPartFiles", () => {
  it("removes only .part-* files, recursively, and returns the count", async () => {
    const sub = path.join(outRoot, "a", "b");
    await mkdir(sub, { recursive: true });
    // Two part files (one nested), plus a normal file that must survive.
    await writeFile(path.join(outRoot, "x.json.part-1234-abcdef01"), "tmp");
    await writeFile(path.join(sub, "y.png.part-9999-deadbeef"), "tmp");
    await writeFile(path.join(sub, "keep.json"), "{}");

    const removed = await sweepPartFiles(outRoot);
    expect(removed).toBe(2);

    const { readdir } = await import("node:fs/promises");
    expect(await readdir(outRoot)).not.toContain("x.json.part-1234-abcdef01");
    expect(await readdir(sub)).toEqual(["keep.json"]);
  });

  it("returns 0 for a missing root", async () => {
    const removed = await sweepPartFiles(path.join(outRoot, "does-not-exist"));
    expect(removed).toBe(0);
  });
});
