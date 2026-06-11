/**
 * MANUAL live smoke for the real .fig downloader. NOT imported by tests/CI —
 * it launches a real browser and hits figma.com with your saved session.
 *
 * Prereqs:
 *   1. `figma-exporter login --browser` (or run the wizard) to save a session.
 *   2. Run: `pnpm tsx scripts/smoke-fig.ts <fileKeyOrUrl> [--headed]`
 *
 * It downloads the file's .fig to a temp dir, asserts the size is sane, and logs
 * the leading magic bytes so you can confirm the on-the-wire format ("fig-kiwi"
 * expected). Exit 0 on success, non-zero on any failure.
 *
 * Example:
 *   pnpm tsx scripts/smoke-fig.ts https://www.figma.com/design/ABC123.../My-File --headed
 */

import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { sessionFilePath } from "../src/config/paths.js";
import { parseFileRef } from "../src/core/refs.js";
import { createPlaywrightFigDownloader } from "../src/fig/playwright.js";
import type {
  ArtifactKind,
  ArtifactState,
  FileResult,
  PlannedFile,
  Reporter,
} from "../src/types.js";

/** A console Reporter so the downloader's detail/warn lines are visible. */
const reporter: Reporter = {
  fileStart(_f: PlannedFile, _i: number, _n: number): void {},
  step(
    _f: PlannedFile,
    step: ArtifactKind,
    state: ArtifactState | "running",
    detail?: string,
  ): void {
    console.log(`  [${step}] ${state}${detail ? ` — ${detail}` : ""}`);
  },
  warn(msg: string): void {
    console.log(`  warn: ${msg}`);
  },
  done(_results: FileResult[]): void {},
};

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const headed = args.includes("--headed");
  const positional = args.filter((a) => !a.startsWith("--"));
  const rawRef = positional[0];

  if (!rawRef) {
    console.error(
      "usage: pnpm tsx scripts/smoke-fig.ts <fileKeyOrUrl> [--headed]",
    );
    process.exitCode = 2;
    return;
  }

  // Accept a raw key or any file URL.
  const fileKey = parseFileRef(rawRef) ?? rawRef;

  const sessionPath = sessionFilePath();
  console.log(`session: ${sessionPath}`);
  console.log(`file key: ${fileKey}`);
  console.log(`headed: ${headed}`);

  const outDir = await mkdtemp(path.join(tmpdir(), "fe-smoke-fig-"));
  const dest = path.join(outDir, `${fileKey}.fig`);

  const downloader = createPlaywrightFigDownloader({
    headed,
    sessionPath,
    report: reporter,
  });

  try {
    console.log("ensuring browser/session ready…");
    await downloader.ensureReady();
    console.log("downloading .fig…");
    const { bytes } = await downloader.downloadFig(fileKey, dest);

    const size = (await stat(dest)).size;
    const head = await readFile(dest);
    const magic = head.subarray(0, 8).toString("latin1");
    const hex = [...head.subarray(0, 8)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join(" ");

    console.log(`\nOK: wrote ${bytes} bytes to ${dest}`);
    console.log(`first 8 bytes: ${hex}  ("${magic}")`);

    if (size <= 1024) {
      throw new Error(`suspiciously small (${size} bytes)`);
    }
    console.log(
      magic.startsWith("fig-kiwi")
        ? "magic looks right (fig-kiwi)"
        : `magic differs from "fig-kiwi" — inspect the file`,
    );
  } finally {
    await downloader.close();
  }
}

main().catch((err: unknown) => {
  console.error("\nSMOKE FAILED:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
