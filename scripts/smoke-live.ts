/**
 * V2 LIVE-SMOKE assertion harness. Run this against a REAL export directory
 * AFTER a real figma-exporter run to confirm output integrity.
 *
 * NOT imported by tests/CI — never runs in automated pipelines.
 *
 * Usage:
 *   pnpm exec tsx scripts/smoke-live.ts <exportDir> [--zip <zipPath>]
 *
 * Prints a ✔/✘ checklist and exits 0 (all pass) or 1 (any failure).
 */

import { spawn } from "node:child_process";
import { open, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { PDFDocument } from "pdf-lib";
import type { ManifestDoc } from "../src/types.js";

// ---------------------------------------------------------------------------
// Tiny output helpers
// ---------------------------------------------------------------------------

let anyFail = false;

function pass(label: string, note = ""): void {
  console.log(`  ✔ ${label}${note ? `  (${note})` : ""}`);
}

function fail(label: string, detail = ""): void {
  anyFail = true;
  console.log(`  ✘ ${label}${detail ? `  — ${detail}` : ""}`);
}

function info(msg: string): void {
  console.log(`    ${msg}`);
}

function section(title: string): void {
  console.log(`\n── ${title}`);
}

// ---------------------------------------------------------------------------
// Magic-byte image sniffer (inlined from src/steps/assets.ts logic)
// ---------------------------------------------------------------------------

function sniffImageExt(
  b: Uint8Array,
): ".png" | ".jpg" | ".gif" | ".webp" | ".bin" {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47)
    return ".png";
  if (b[0] === 0xff && b[1] === 0xd8) return ".jpg";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38)
    return ".gif";
  if (
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  )
    return ".webp";
  return ".bin";
}

async function readFirstBytes(
  filePath: string,
  n: number,
): Promise<Uint8Array> {
  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return new Uint8Array(buf.buffer, 0, bytesRead);
  } finally {
    await fh.close();
  }
}

// ---------------------------------------------------------------------------
// Assertion checks
// ---------------------------------------------------------------------------

async function checkManifest(
  exportDir: string,
): Promise<ManifestDoc | undefined> {
  section("1. manifest.json");
  const mPath = path.join(exportDir, "manifest.json");
  let raw: string;
  try {
    raw = await readFile(mPath, "utf8");
  } catch {
    fail("manifest.json readable", "file not found or unreadable");
    return undefined;
  }
  let doc: ManifestDoc;
  try {
    doc = JSON.parse(raw) as ManifestDoc;
  } catch {
    fail("manifest.json parses as JSON");
    return undefined;
  }
  pass("manifest.json parses as JSON");

  if (doc.manifestVersion === 1) {
    pass("manifestVersion is 1");
  } else {
    fail("manifestVersion is 1", `got ${String(doc.manifestVersion)}`);
  }

  const fileCount = Object.keys(doc.files).length;
  if (fileCount >= 1) {
    pass(`≥1 file entry`, `${fileCount} entries`);
  } else {
    fail("≥1 file entry", "no file entries in manifest");
  }

  return doc;
}

async function checkArtifactsOnDisk(
  exportDir: string,
  doc: ManifestDoc,
): Promise<void> {
  section("2. manifest artifacts exist on disk");
  const entries = Object.entries(doc.files);
  let checked = 0;
  let missing = 0;
  for (const [key, entry] of entries) {
    for (const [kind, artifact] of Object.entries(entry.artifacts)) {
      if (!artifact || artifact.skipped) continue;
      const relPath = artifact.path;
      const absPath = relPath ? path.join(exportDir, entry.dir, relPath) : null;
      if (!absPath) continue;
      checked++;
      try {
        const s = await stat(absPath);
        if (s.size === 0) {
          fail(`${key}/${kind}: ${relPath}`, "exists but is empty (0 bytes)");
          missing++;
        }
      } catch {
        fail(`${key}/${kind}: ${relPath}`, "not found on disk");
        missing++;
      }
    }
  }
  if (checked === 0) {
    info("no recorded artifact paths to check (path field absent on all)");
  } else if (missing === 0) {
    pass(`all ${checked} recorded artifact paths present on disk`);
  } else {
    info(`${missing} of ${checked} artifacts missing or empty`);
  }
}

async function checkDocumentJson(
  exportDir: string,
  doc: ManifestDoc,
): Promise<void> {
  section("3. document.json");
  const entries = Object.entries(doc.files);
  let checked = 0;
  for (const [, entry] of entries) {
    const docPath = path.join(exportDir, entry.dir, "document.json");
    let s: { size: number };
    try {
      s = await stat(docPath);
    } catch {
      fail(`${entry.dir}/document.json`, "not found");
      continue;
    }
    checked++;
    const MB50 = 50 * 1024 * 1024;
    if (s.size >= MB50) {
      pass(
        `${entry.dir}/document.json`,
        `large file (${(s.size / 1024 / 1024).toFixed(1)} MB) — skipping parse`,
      );
      continue;
    }
    let parsed: { document?: { children?: unknown } };
    try {
      const text = await readFile(docPath, "utf8");
      parsed = JSON.parse(text) as { document?: { children?: unknown } };
    } catch {
      fail(`${entry.dir}/document.json`, "not valid JSON");
      continue;
    }
    if (Array.isArray(parsed?.document?.children)) {
      pass(
        `${entry.dir}/document.json`,
        `${(parsed.document.children as unknown[]).length} canvas(es)`,
      );
    } else {
      fail(`${entry.dir}/document.json`, "missing .document.children array");
    }
  }
  if (checked === 0) info("no document.json files checked");
}

async function checkMetaAndThumbnail(
  exportDir: string,
  doc: ManifestDoc,
): Promise<void> {
  section("4. meta.json + thumbnail.png");
  for (const [, entry] of Object.entries(doc.files)) {
    const metaPath = path.join(exportDir, entry.dir, "meta.json");
    try {
      const raw = await readFile(metaPath, "utf8");
      JSON.parse(raw);
      pass(`${entry.dir}/meta.json`);
    } catch {
      fail(`${entry.dir}/meta.json`, "missing or invalid JSON");
    }

    const thumbPath = path.join(exportDir, entry.dir, "thumbnail.png");
    try {
      const bytes = await readFirstBytes(thumbPath, 8);
      // PNG: \x89PNG  or  JPEG: \xff\xd8
      const isPng =
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47;
      const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
      if (isPng || isJpeg) {
        pass(`${entry.dir}/thumbnail.png`, isPng ? "PNG" : "JPEG");
      } else {
        const hex = [...bytes]
          .map((b) => b.toString(16).padStart(2, "0"))
          .join(" ");
        fail(`${entry.dir}/thumbnail.png`, `unexpected magic bytes: ${hex}`);
      }
    } catch {
      fail(`${entry.dir}/thumbnail.png`, "not found or unreadable");
    }
  }
}

async function checkPdfs(exportDir: string, doc: ManifestDoc): Promise<void> {
  section("5. PDF files");
  let anyPdf = false;
  let totalSkippedFrames = 0;
  const skippedFrameFiles: string[] = [];

  for (const [, entry] of Object.entries(doc.files)) {
    const pdfArtifact = entry.artifacts.pdf;
    if (!pdfArtifact || pdfArtifact.skipped) continue;
    const relPath = pdfArtifact.path;
    if (!relPath) continue;
    anyPdf = true;

    const pdfPath = path.join(exportDir, entry.dir, relPath);
    let bytes: Uint8Array;
    try {
      bytes = await readFile(pdfPath);
    } catch {
      fail(`${entry.dir}/${relPath}`, "not found");
      continue;
    }

    let pdf: PDFDocument;
    try {
      pdf = await PDFDocument.load(bytes, { ignoreEncryption: true });
    } catch (e) {
      fail(
        `${entry.dir}/${relPath}`,
        `pdf-lib load failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      continue;
    }

    const pageCount = pdf.getPageCount();
    const recordedPages = pdfArtifact.pages;
    const sf = pdfArtifact.skippedFrames ?? 0;

    if (pageCount >= 1) {
      if (recordedPages !== undefined && pageCount !== recordedPages) {
        fail(
          `${entry.dir}/${relPath}`,
          `pageCount mismatch: on-disk ${pageCount} vs manifest ${recordedPages}`,
        );
      } else {
        const note =
          recordedPages !== undefined
            ? `${pageCount} pages (matches manifest)`
            : `${pageCount} pages`;
        pass(`${entry.dir}/${relPath}`, note);
      }
    } else {
      fail(`${entry.dir}/${relPath}`, "pageCount < 1");
    }

    if (sf > 0) {
      info(
        `  skippedFrames=${sf} recorded for ${relPath} — see section-fallback WARNING below`,
      );
      totalSkippedFrames += sf;
      skippedFrameFiles.push(entry.dir);
    }
  }

  if (!anyPdf) info("no pdf artifacts recorded in manifest (--no-pdf run?)");

  if (totalSkippedFrames > 0) {
    console.log(
      "\n⚠ WARNING — SECTION/CANVAS-FALLBACK: " +
        `${totalSkippedFrames} total skippedFrames recorded across ` +
        `${skippedFrameFiles.length} file(s): ${skippedFrameFiles.join(", ")}\n` +
        "  Open those files in Figma and check whether the missing frames are:\n" +
        "  a) SECTION nodes (Figma API returns them as type=SECTION, which the\n" +
        "     exporter may skip if they are empty or not renderable), OR\n" +
        "  b) empty canvases (no frames at all on that page).\n" +
        "  If the missing frames matter, report as a bug in src/steps/pdf.ts.",
    );
  }
}

async function checkFigFiles(
  exportDir: string,
  doc: ManifestDoc,
): Promise<void> {
  section("6. .fig binaries");
  let anyFig = false;

  for (const [, entry] of Object.entries(doc.files)) {
    const figArtifact = entry.artifacts.fig;
    if (!figArtifact || figArtifact.skipped) continue;
    const relPath = figArtifact.path;
    if (!relPath) continue;
    anyFig = true;

    const figPath = path.join(exportDir, entry.dir, relPath);
    let s: { size: number };
    try {
      s = await stat(figPath);
    } catch {
      fail(`${entry.dir}/${relPath}`, "not found");
      continue;
    }

    if (s.size <= 10 * 1024) {
      fail(`${entry.dir}/${relPath}`, `suspiciously small: ${s.size} bytes`);
      continue;
    }

    const head = await readFirstBytes(figPath, 8);
    const hex = [...head].map((b) => b.toString(16).padStart(2, "0")).join(" ");
    const startsHtml = head[0] === 0x3c; // '<'
    const startsJson = head[0] === 0x7b; // '{'

    if (startsHtml || startsJson) {
      fail(
        `${entry.dir}/${relPath}`,
        `first byte is '${String.fromCharCode(head[0] ?? 0)}' — likely an error response, not a binary`,
      );
      continue;
    }

    // Detect container format (both are expected/verified).
    const isFigKiwi =
      head[0] === 0x66 &&
      head[1] === 0x69 &&
      head[2] === 0x67 &&
      head[3] === 0x2d; // "fig-"
    const isPkZip =
      head[0] === 0x50 &&
      head[1] === 0x4b &&
      head[2] === 0x03 &&
      head[3] === 0x04;
    const containerLabel = isFigKiwi
      ? "fig-kiwi (legacy)"
      : isPkZip
        ? "zip-container (current)"
        : `unknown (${hex})`;

    if (isFigKiwi || isPkZip) {
      pass(
        `${entry.dir}/${relPath}`,
        `${(s.size / 1024).toFixed(0)} KB — ✔ verified: ${containerLabel}`,
      );
    } else {
      // Unknown magic — informational, not a failure (soft policy matches verifyFigBytes).
      pass(`${entry.dir}/${relPath}`, `${(s.size / 1024).toFixed(0)} KB`);
      info(
        `  ⚠ unrecognised container format: first 8 bytes ${hex} — informational, keeping`,
      );
    }
  }

  if (!anyFig) info("no fig artifacts recorded in manifest (--fig not used?)");
}

async function checkAssets(exportDir: string, doc: ManifestDoc): Promise<void> {
  section("7. assets/images/* magic bytes");
  let anyAssets = false;
  let totalBad = 0;
  let totalOk = 0;

  for (const [, entry] of Object.entries(doc.files)) {
    const assetsDir = path.join(exportDir, entry.dir, "assets", "images");
    let files: string[];
    try {
      files = (await readdir(assetsDir)).filter((f) => !f.startsWith("."));
    } catch {
      continue; // no assets dir — fine if --no-assets or no images
    }

    anyAssets = true;
    for (const file of files) {
      const ext = path.extname(file) as
        | ".png"
        | ".jpg"
        | ".gif"
        | ".webp"
        | ".bin"
        | string;
      const filePath = path.join(assetsDir, file);
      const bytes = await readFirstBytes(filePath, 16);
      const sniffed = sniffImageExt(bytes);

      if (sniffed === ".bin") {
        // unknown format — warn but don't hard-fail (could be a new format)
        info(`  ? ${entry.dir}/assets/images/${file} — unknown magic bytes`);
        totalOk++; // informational only
      } else if (sniffed !== ext) {
        fail(
          `${entry.dir}/assets/images/${file}`,
          `extension is ${ext} but magic matches ${sniffed}`,
        );
        totalBad++;
      } else {
        totalOk++;
      }
    }
  }

  if (!anyAssets) {
    info("no assets/images directories found");
  } else if (totalBad === 0) {
    pass(`${totalOk} asset file(s) — all magic bytes match extension`);
  }
}

async function checkErrorsLog(exportDir: string): Promise<void> {
  section("8. errors.log");
  const logPath = path.join(exportDir, "errors.log");
  let content: string;
  try {
    content = await readFile(logPath, "utf8");
  } catch {
    pass("errors.log absent (clean run)");
    return;
  }

  const lines = content.split("\n").filter((l) => l.trim() !== "");
  info(`errors.log present — ${lines.length} line(s)`);
  const preview = lines.slice(0, 3);
  for (const l of preview) info(`  > ${l}`);
  if (lines.length > 3) info(`  … (${lines.length - 3} more)`);

  // Redaction sanity: no raw Figma tokens or S3 pre-signed URLs
  if (/figd_[A-Za-z0-9_-]{10,}/.test(content)) {
    fail(
      "errors.log redaction",
      "contains figd_ token pattern — REDACT before sharing",
    );
  } else {
    pass("errors.log: no figd_ token pattern");
  }

  if (/\?X-Amz/.test(content)) {
    fail(
      "errors.log redaction",
      "contains ?X-Amz presigned URL — REDACT before sharing",
    );
  } else {
    pass("errors.log: no ?X-Amz presigned URL pattern");
  }
}

function spawnAsync(
  cmd: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const outBufs: Buffer[] = [];
    const errBufs: Buffer[] = [];
    child.stdout.on("data", (b: Buffer) => outBufs.push(b));
    child.stderr.on("data", (b: Buffer) => errBufs.push(b));
    child.on("close", (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(outBufs).toString("utf8"),
        stderr: Buffer.concat(errBufs).toString("utf8"),
      });
    });
  });
}

async function checkZip(zipPath: string): Promise<void> {
  section("9. zip integrity");

  // Check unzip available
  const which = await spawnAsync("which", ["unzip"]);
  if (which.code !== 0) {
    info("unzip not found — skipping zip test");
    return;
  }

  // unzip -t (test archive integrity)
  const test = await spawnAsync("unzip", ["-t", zipPath]);
  if (test.code === 0) {
    pass("unzip -t clean");
  } else {
    fail("unzip -t failed", test.stderr.trim().split("\n")[0] ?? "");
  }

  // unzip -l (listing)
  const list = await spawnAsync("unzip", ["-l", zipPath]);
  const listing = list.stdout;

  if (listing.includes("manifest.json")) {
    pass("zip contains manifest.json");
  } else {
    fail("zip contains manifest.json", "not found in listing");
  }

  // Forbidden entries
  const forbidden: Array<[RegExp, string]> = [
    [/config\.json/, "config.json"],
    [/figma-session\.json/, "figma-session.json"],
    [/\.part-/, ".part-* partial file"],
  ];
  for (const [pattern, label] of forbidden) {
    if (pattern.test(listing)) {
      fail(`zip must not contain ${label}`, "found in listing");
    } else {
      pass(`zip free of ${label}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const zipIdx = args.indexOf("--zip");
  const zipPath = zipIdx !== -1 ? args[zipIdx + 1] : undefined;
  const positional = args.filter((_, i) => {
    if (args[i - 1] === "--zip") return false;
    if (args[i] === "--zip") return false;
    return true;
  });
  const exportDir = positional[0];

  if (!exportDir) {
    console.error(
      "usage: pnpm exec tsx scripts/smoke-live.ts <exportDir> [--zip <zipPath>]",
    );
    process.exitCode = 2;
    return;
  }

  console.log(`figma-exporter live smoke: ${exportDir}`);
  if (zipPath) console.log(`zip: ${zipPath}`);

  // Run all checks
  const doc = await checkManifest(exportDir);
  if (doc) {
    await checkArtifactsOnDisk(exportDir, doc);
    await checkDocumentJson(exportDir, doc);
    await checkMetaAndThumbnail(exportDir, doc);
    await checkPdfs(exportDir, doc);
    await checkFigFiles(exportDir, doc);
    await checkAssets(exportDir, doc);
  }
  await checkErrorsLog(exportDir);
  if (zipPath) {
    await checkZip(zipPath);
  } else {
    console.log("\n── 9. zip integrity\n    (--zip not provided — skipped)");
  }

  console.log(`\n${"─".repeat(50)}`);
  if (anyFail) {
    console.log("FAIL — one or more checks did not pass.");
    process.exitCode = 1;
  } else {
    console.log("PASS — all checks passed.");
    process.exitCode = 0;
  }
}

main().catch((err: unknown) => {
  console.error(
    "\nSMOKE-LIVE CRASHED:",
    err instanceof Error ? err.message : err,
  );
  process.exitCode = 1;
});
