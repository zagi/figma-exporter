/**
 * `meta` step: fetch file metadata and write it as `meta.json`.
 *
 * The API client already retries the GET and validates JSON; we just persist
 * the parsed object atomically. Returns the byte size for manifest reporting.
 */

import type { ExportContext, PlannedFile } from "../types.js";
import { atomicWriteJson } from "../util/fs.js";

export async function runMetaStep(
  ctx: ExportContext,
  file: PlannedFile,
): Promise<{ bytes: number }> {
  const meta = await ctx.api.getFileMeta(file.key);
  const json = JSON.stringify(meta, null, 2);
  await atomicWriteJson(`${file.dir}/meta.json`, meta);
  return { bytes: Buffer.byteLength(json) };
}
