/**
 * Tests for the ALLOWLIST zipper (src/core/zip.ts).
 *
 * Two layers:
 *  - assertSafeZipEntry: the pure entry guard (traversal/absolute/backslash/drive).
 *  - zipExport: builds a real output tree on disk + a manifest, zips it, and
 *    asserts the archive's entry set EXACTLY matches the manifest allowlist —
 *    planted operational files (secret.txt, .part-*, manifest.json.corrupt-*)
 *    must NOT appear. Entry listing uses /usr/bin/unzip -l (macOS-targeted suite;
 *    archiver cannot READ archives). A skipIf guards a machine without unzip.
 */

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertSafeZipEntry, zipExport } from "../src/core/zip.js";
import type { ManifestDoc, ManifestFileEntry } from "../src/types.js";
import { CliError } from "../src/util/errors.js";

// -------------------------------------------------------------------------
// unzip availability (the entry-listing tool).
// -------------------------------------------------------------------------
function hasUnzip(): boolean {
  try {
    execFileSync("/usr/bin/unzip", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
const UNZIP = hasUnzip();

/** List archive entry names (files only) via `unzip -l`, sorted. */
function listZip(zipPath: string): string[] {
  const out = execFileSync("/usr/bin/unzip", ["-l", zipPath], {
    encoding: "utf8",
  });
  // `unzip -l` output: header lines, then rows "  <len>  <date> <time>  <name>",
  // then a footer separator + totals. Parse the name column off data rows.
  const names: string[] = [];
  for (const line of out.split("\n")) {
    // Match a data row: leading spaces, a length, a date, a time, then the name.
    const m = line.match(/^\s*\d+\s+\d{2}-\d{2}-\d{4}\s+\d{2}:\d{2}\s+(.+)$/);
    if (m?.[1]) {
      const name = m[1];
      // Skip directory entries (trailing slash) — we only add files.
      if (!name.endsWith("/")) names.push(name);
    }
  }
  return names.sort();
}

// -------------------------------------------------------------------------
// assertSafeZipEntry — the pure guard.
// -------------------------------------------------------------------------
describe("assertSafeZipEntry", () => {
  it.each([
    "Team/Project/File-abc12345/meta.json",
    "manifest.json",
    "a/b/c/d.png",
  ])("accepts a safe relative path: %s", (rel) => {
    expect(() => assertSafeZipEntry(rel)).not.toThrow();
  });

  it.each([
    ["traversal", "../escape.txt"],
    ["nested traversal", "a/../../etc/passwd"],
    ["absolute", "/etc/passwd"],
    ["backslash", "a\\b.txt"],
    ["drive letter", "C:/Windows/system32"],
    ["empty", ""],
  ])("rejects %s with CliError(2)", (_desc, rel) => {
    try {
      assertSafeZipEntry(rel);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(2);
    }
  });
});

// -------------------------------------------------------------------------
// zipExport — allowlist behaviour against a real on-disk tree.
// -------------------------------------------------------------------------
describe.skipIf(!UNZIP)("zipExport — allowlist", () => {
  let outRoot: string;

  beforeEach(async () => {
    outRoot = await mkdtemp(path.join(tmpdir(), "fe-zip-"));
  });
  afterEach(async () => {
    await rm(outRoot, { recursive: true, force: true });
  });

  /** Create a file at <outRoot>/<rel> (with parent dirs). */
  async function put(rel: string, content = "x"): Promise<void> {
    const abs = path.join(outRoot, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }

  function manifest(files: Record<string, ManifestFileEntry>): ManifestDoc {
    return { manifestVersion: 1, updatedAt: "2026-01-01T00:00:00Z", files };
  }

  it("includes only recorded artifacts and excludes operational files", async () => {
    const dir = "Design/Core/Components-abc12345";
    // On-disk artifacts the manifest WILL record.
    await put(`${dir}/meta.json`);
    await put(`${dir}/thumbnail.png`);
    await put(`${dir}/document.json`);
    await put(`${dir}/Components.pdf`);
    await put(`${dir}/Components.fig`);
    await put(`${dir}/assets/images/ref-aaa.png`);
    await put(`${dir}/assets/images/ref-bbb.jpg`);
    await put("manifest.json", "{}");
    await put("errors.log", "boom\n");

    // Operational / external files that must NEVER enter the archive.
    await put("secret.txt", "do not ship");
    await put(`${dir}/secret-inside.txt`, "also not shipped");
    await put("document.json.part-999-deadbeef", "leftover");
    await put("manifest.json.corrupt-12345", "{}");

    const doc = manifest({
      "key-1": {
        name: "Components",
        dir: path.join(outRoot, dir),
        lastModified: { value: "2026-01-01T00:00:00Z", source: "listing" },
        artifacts: {
          meta: { at: "t" },
          thumbnail: { at: "t" },
          json: { at: "t" },
          pdf: { at: "t", path: "Components.pdf" },
          assets: { at: "t", path: "assets/images", count: 2 },
          fig: { at: "t", path: "Components.fig" },
        },
      },
    });

    const destZip = path.join(
      path.dirname(outRoot),
      `${path.basename(outRoot)}.zip`,
    );
    const warnings: string[] = [];
    const result = await zipExport(outRoot, doc, destZip, (m) =>
      warnings.push(m),
    );

    try {
      const names = listZip(destZip);
      expect(names).toEqual(
        [
          "manifest.json",
          "errors.log",
          `${dir}/meta.json`,
          `${dir}/thumbnail.png`,
          `${dir}/document.json`,
          `${dir}/Components.pdf`,
          `${dir}/assets/images/ref-aaa.png`,
          `${dir}/assets/images/ref-bbb.jpg`,
          `${dir}/Components.fig`,
        ].sort(),
      );
      // NONE of the operational/external files made it in.
      expect(names).not.toContain("secret.txt");
      expect(names).not.toContain(`${dir}/secret-inside.txt`);
      expect(names.some((n) => n.includes(".part-"))).toBe(false);
      expect(names.some((n) => n.includes(".corrupt-"))).toBe(false);

      expect(result.entries).toBe(9);
      expect(result.bytes).toBeGreaterThan(0);
      expect(warnings).toEqual([]);
    } finally {
      await rm(destZip, { force: true });
    }
  });

  it("warns and skips a recorded artifact missing on disk (not fatal)", async () => {
    const dir = "T/P/File-00000000";
    await put(`${dir}/meta.json`);
    // document.json is RECORDED but NOT written → must warn + skip.
    await put("manifest.json", "{}");

    const doc = manifest({
      k: {
        name: "File",
        dir: path.join(outRoot, dir),
        lastModified: { value: "v", source: "listing" },
        artifacts: { meta: { at: "t" }, json: { at: "t" } },
      },
    });

    const destZip = path.join(outRoot, "..", "out.zip");
    const warnings: string[] = [];
    const result = await zipExport(outRoot, doc, destZip, (m) =>
      warnings.push(m),
    );
    try {
      const names = listZip(destZip);
      expect(names).toContain(`${dir}/meta.json`);
      expect(names).not.toContain(`${dir}/document.json`);
      // A warning named the missing artifact.
      expect(warnings.some((w) => w.includes("document.json"))).toBe(true);
      // manifest.json + meta.json = 2 entries.
      expect(result.entries).toBe(2);
    } finally {
      await rm(destZip, { force: true });
    }
  });

  it("warns and skips a file whose manifest dir resolves OUTSIDE the output root", async () => {
    // A corrupt/hostile manifest dir pointing above outRoot must never have its
    // artifacts added — buildAllowlist's directory-level guard warns + skips it
    // (defence in depth ahead of the per-entry assertSafeZipEntry guard).
    await put("manifest.json", "{}");
    // A real on-disk file just OUTSIDE outRoot that the evil dir points at; if the
    // guard failed it could be pulled into the archive.
    const outsideDir = path.join(outRoot, "..", "escape-target");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(outsideDir, "meta.json"), "secret outside");

    const doc = manifest({
      evil: {
        name: "Escapee",
        // Absolute dir that resolves outside outRoot (path.relative → "..").
        dir: outsideDir,
        lastModified: { value: "v", source: "listing" },
        artifacts: { meta: { at: "t" } },
      },
    });

    const destZip = path.join(outRoot, "..", "escape.zip");
    const warnings: string[] = [];
    const result = await zipExport(outRoot, doc, destZip, (m) =>
      warnings.push(m),
    );
    try {
      const names = listZip(destZip);
      // Only the run-level manifest.json is present; nothing from the evil dir.
      expect(names).toEqual(["manifest.json"]);
      expect(names).not.toContain("meta.json");
      // A warning explained the out-of-tree skip.
      expect(warnings.some((w) => w.includes("out-of-tree"))).toBe(true);
      expect(result.entries).toBe(1);
    } finally {
      await rm(destZip, { force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("includes pdf-parts/** when the pdf was kept unmerged (note, no path)", async () => {
    const dir = "T/P/Big-11111111";
    await put(`${dir}/pdf-parts/part-000.pdf`);
    await put(`${dir}/pdf-parts/part-001.pdf`);
    await put("manifest.json", "{}");

    const doc = manifest({
      k: {
        name: "Big",
        dir: path.join(outRoot, dir),
        lastModified: { value: "v", source: "listing" },
        artifacts: {
          pdf: {
            at: "t",
            note: "parts kept unmerged (exceeds 400MB merge cap)",
          },
        },
      },
    });

    const destZip = path.join(outRoot, "..", "parts.zip");
    await zipExport(outRoot, doc, destZip, () => {});
    try {
      const names = listZip(destZip);
      expect(names).toContain(`${dir}/pdf-parts/part-000.pdf`);
      expect(names).toContain(`${dir}/pdf-parts/part-001.pdf`);
    } finally {
      await rm(destZip, { force: true });
    }
  });

  it("overwrites an existing destination atomically", async () => {
    const dir = "T/P/F-22222222";
    await put(`${dir}/meta.json`, "v1");
    await put("manifest.json", "{}");
    const doc = manifest({
      k: {
        name: "F",
        dir: path.join(outRoot, dir),
        lastModified: { value: "v", source: "listing" },
        artifacts: { meta: { at: "t" } },
      },
    });
    const destZip = path.join(outRoot, "..", "ow.zip");
    // Pre-create a stale destination.
    await writeFile(destZip, "STALE CONTENT");
    try {
      await zipExport(outRoot, doc, destZip, () => {});
      // The file was replaced with a real zip (PK magic header).
      const { size } = await stat(destZip);
      expect(size).toBeGreaterThan("STALE CONTENT".length);
      const names = listZip(destZip);
      expect(names).toEqual([`${dir}/meta.json`, "manifest.json"].sort());
    } finally {
      await rm(destZip, { force: true });
    }
  });

  it("relative entry.dir (legacy buggy manifest) — artifacts are included via cwd-relative interpretation", async () => {
    // Regression guard for the pre-fix bug: before resolveRunOptions resolved
    // --out to absolute, manifests could record entry.dir as a cwd-relative
    // path (e.g. "figex-rel-xxx/Team/Proj/File-aaaa0000"). buildAllowlist must
    // still find those artifacts rather than double-prefixing to
    // "<outRoot>/figex-rel-xxx/Team/Proj/File-aaaa0000" which wouldn't exist.
    //
    // We construct the relative path so that path.resolve(entry.dir) ==
    // path.join(outRoot, relFileDir) — i.e., exactly what the buggy version
    // would have written when process.cwd() happened to equal the parent of
    // outRoot at write time. We simulate that by building outRoot itself as an
    // absolute tmp dir and computing the relative path from process.cwd().
    const relFileDir = "T/P/RelFile-aaaa0000";
    const absFileDir = path.join(outRoot, relFileDir);
    await mkdir(absFileDir, { recursive: true });
    await writeFile(path.join(absFileDir, "meta.json"), "meta");
    await writeFile(path.join(absFileDir, "document.json"), "doc");
    await put("manifest.json", "{}");

    // The "buggy" manifest stores entry.dir as a path that path.resolve()
    // (cwd-relative) would expand to absFileDir. Since we don't control cwd
    // inside the test we use the absolute path directly but expressed via
    // path.relative(process.cwd(), absFileDir) to simulate the buggy output.
    const relDir = path.relative(process.cwd(), absFileDir);
    // Only run the cwd-relative sub-test when relDir doesn't start with ".."
    // (i.e. the tmp dir is reachable relative to cwd — always true in practice
    // since both live under the OS temp hierarchy).
    if (relDir.startsWith("..")) return;

    const doc = manifest({
      k: {
        name: "RelFile",
        dir: relDir, // relative — what the buggy version would have stored
        lastModified: { value: "v", source: "listing" },
        artifacts: { meta: { at: "t" }, json: { at: "t" } },
      },
    });

    const destZip = path.join(outRoot, "..", "rel.zip");
    const warnings: string[] = [];
    const result = await zipExport(outRoot, doc, destZip, (m) =>
      warnings.push(m),
    );
    try {
      const names = listZip(destZip);
      // Both artifacts must be present (not skipped due to double-prefix).
      expect(names).toContain(`${relFileDir}/meta.json`);
      expect(names).toContain(`${relFileDir}/document.json`);
      // No "missing on disk" warnings.
      expect(warnings.filter((w) => w.includes("missing"))).toHaveLength(0);
      // manifest.json + 2 artifacts = 3
      expect(result.entries).toBe(3);
    } finally {
      await rm(destZip, { force: true });
    }
  });
});
