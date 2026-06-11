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

describe("isFresh — pdf recorded path", () => {
  it("is fresh when the recorded relative pdf path exists on disk", async () => {
    const m = await openManifest(outRoot);
    const f = planned("KEY1234567890abcd", "File");
    await mkdir(f.dir, { recursive: true });
    await m.beginFile(f);
    // pdf has no FIXED primary file → markDone records its filename as `path`.
    await m.markDone(f.key, "pdf", { bytes: 10, pages: 2, path: "File.pdf" });
    await writeFile(path.join(f.dir, "File.pdf"), "%PDF");
    expect(await m.isFresh(f, "pdf")).toBe(true);
  });

  it("is NOT fresh when the recorded pdf path is missing on disk", async () => {
    const m = await openManifest(outRoot);
    const f = planned("KEY1234567890abcd", "File");
    await mkdir(f.dir, { recursive: true });
    await m.beginFile(f);
    await m.markDone(f.key, "pdf", { bytes: 10, pages: 2, path: "File.pdf" });
    // Note: File.pdf NOT written → must re-run.
    expect(await m.isFresh(f, "pdf")).toBe(false);
  });

  it("is NOT fresh when a pdf artifact recorded no path (e.g. kept unmerged)", async () => {
    const m = await openManifest(outRoot);
    const f = planned("KEY1234567890abcd", "File");
    await mkdir(f.dir, { recursive: true });
    await m.beginFile(f);
    // No `path` (parts kept unmerged) → nothing to verify → not fresh.
    await m.markDone(f.key, "pdf", {
      bytes: 99,
      pages: 2,
      note: "parts kept unmerged (exceeds merge cap)",
    });
    expect(await m.isFresh(f, "pdf")).toBe(false);
  });

  it("resolves the recorded pdf path against the dir after a rename → still fresh", async () => {
    const m = await openManifest(outRoot);
    const oldFile = planned("KEY1234567890abcd", "Old Name");
    await mkdir(oldFile.dir, { recursive: true });
    await m.beginFile(oldFile);
    await m.markDone(oldFile.key, "pdf", {
      bytes: 10,
      pages: 1,
      path: "Old Name.pdf",
    });
    await writeFile(path.join(oldFile.dir, "Old Name.pdf"), "%PDF");

    // Same key, new dir → beginFile moves the directory (and the pdf inside it).
    const renamed = planned("KEY1234567890abcd", "New Name");
    const { renamedFrom } = await m.beginFile(renamed);
    expect(renamedFrom).toBe(oldFile.dir);
    // The recorded relative path ("Old Name.pdf") now resolves under the renamed
    // dir, where the file moved to → still fresh, no re-render needed.
    expect(await m.isFresh(renamed, "pdf")).toBe(true);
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

describe("concurrent markDone — lost-update guard", () => {
  it("fires 20 interleaved markDone pairs; all 40 artifact entries survive on disk", async () => {
    const m = await openManifest(outRoot);

    // Create 40 distinct planned files (20 pairs of two different keys each).
    const files: PlannedFile[] = [];
    for (let i = 0; i < 40; i++) {
      const key = `CONCKEY${String(i).padStart(16, "0")}`;
      const f = planned(key, `ConcFile${i}`);
      files.push(f);
      await mkdir(f.dir, { recursive: true });
    }

    // beginFile all of them sequentially first (establishes entries).
    for (const f of files) {
      await m.beginFile(f);
    }

    // Fire all 40 markDone calls concurrently with no awaits between them.
    await Promise.all(
      files.map((f) => m.markDone(f.key, "meta", { bytes: 1 })),
    );

    // Reload from disk and verify every artifact entry is present.
    const doc = await readManifest();
    for (const f of files) {
      expect(
        doc.files[f.key]?.artifacts.meta,
        `artifact missing for key ${f.key}`,
      ).toBeDefined();
    }
  });
});

describe("beginFile — traversal-guard regression", () => {
  it("rejects a manifest dir pointing outside outRoot; nothing is created outside tmp", async () => {
    // Hand-write a manifest.json with a dir that traverses above outRoot.
    const evilRelDir = "../../evil";
    const evilKey = "EVILKEY1234567890";
    const corruptDoc: ManifestDoc = {
      manifestVersion: 1,
      updatedAt: new Date().toISOString(),
      files: {
        [evilKey]: {
          name: "Evil File",
          dir: evilRelDir, // relative, intentionally outside outRoot
          lastModified: { value: "2026-01-01T00:00:00Z", source: "listing" },
          artifacts: {},
        },
      },
    };
    await writeFile(
      path.join(outRoot, "manifest.json"),
      JSON.stringify(corruptDoc),
    );

    // openManifest will quarantine (wrong manifestVersion shape won't stop it,
    // but the dir is a relative string — asManifestDoc accepts it, so we rely on
    // beginFile's isUnder guard). Reload the manifest instance.
    const m = await openManifest(outRoot);

    // Provide a legitimate new PlannedFile pointing INSIDE outRoot for the same key.
    const legitRelDir = `Dir/Evil-${evilKey.slice(0, 8)}`;
    const legitDir = path.join(outRoot, legitRelDir);
    const legitFile: PlannedFile = {
      key: evilKey,
      name: "Evil File",
      thumbnailUrl: null,
      lastModified: "2026-01-01T00:00:00Z",
      lastModifiedSource: "listing",
      team: null,
      project: null,
      relDir: legitRelDir,
      dir: legitDir,
    };
    await mkdir(legitDir, { recursive: true });

    // beginFile must not attempt a rename to the evil path; no throw expected.
    await expect(m.beginFile(legitFile)).resolves.not.toThrow();

    // Verify nothing was created outside outRoot.
    const resolvedEvil = path.resolve(outRoot, evilRelDir);
    await expect(stat(resolvedEvil)).rejects.toThrow();
  });
});

describe("isFresh — assets kind: partial-fail (skippedAssets > 0) is stale", () => {
  it("assets artifact with skippedAssets > 0 → NOT fresh even with count > 0", async () => {
    const m = await openManifest(outRoot);
    const f = planned("KEY1234567890abcd", "File");
    await mkdir(f.dir, { recursive: true });
    await m.beginFile(f);
    // Record a partial-success: some assets downloaded, some failed.
    await m.markDone(f.key, "assets", {
      count: 1,
      bytes: 100,
      path: "assets/images",
      skippedAssets: 1,
    });
    // Even though path exists on disk: skippedAssets > 0 must return false.
    await mkdir(path.join(f.dir, "assets", "images"), { recursive: true });
    expect(await m.isFresh(f, "assets")).toBe(false);
  });

  it("assets artifact with skippedAssets=0 and path on disk → fresh", async () => {
    const m = await openManifest(outRoot);
    const f = planned("KEY1234567890abcd", "File");
    await mkdir(f.dir, { recursive: true });
    await m.beginFile(f);
    await m.markDone(f.key, "assets", {
      count: 2,
      bytes: 200,
      path: "assets/images",
      skippedAssets: 0,
    });
    await mkdir(path.join(f.dir, "assets", "images"), { recursive: true });
    expect(await m.isFresh(f, "assets")).toBe(true);
  });

  it("assets artifact with count=0 and no skippedAssets → fresh (no-op run)", async () => {
    const m = await openManifest(outRoot);
    const f = planned("KEY1234567890abcd", "File");
    await mkdir(f.dir, { recursive: true });
    await m.beginFile(f);
    await m.markDone(f.key, "assets", { count: 0, bytes: 0 });
    expect(await m.isFresh(f, "assets")).toBe(true);
  });
});

describe("isFresh — count-0 fresh rule scoped to assets (not other path-less kinds)", () => {
  it("fig artifact with no path is NOT fresh (count-0 rule does not apply to fig)", async () => {
    const m = await openManifest(outRoot);
    const f = planned("KEY1234567890abcd", "File");
    await mkdir(f.dir, { recursive: true });
    await m.beginFile(f);
    // Simulate a future `fig` artifact recorded with count=0 but no path.
    await m.markDone(f.key, "fig", { count: 0, bytes: 0 });
    // `fig` is a path-less kind without the assets count-0 rule → stale.
    expect(await m.isFresh(f, "fig")).toBe(false);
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
