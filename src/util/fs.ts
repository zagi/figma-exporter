import { randomBytes } from "node:crypto";
import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

/** Matches the .part-<pid>-<rand> suffix used for atomic writes. */
export const PART_SUFFIX_PATTERN: RegExp = /\.part-\d+-[0-9a-f]+$/;

const WINDOWS_RESERVED = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

/**
 * Replace control characters in a string. `\p{Cc}` covers the full Unicode
 * "Control" general category: C0 (U+0000–U+001F), DEL (U+007F), and C1
 * (U+0080–U+009F). U+2028 LINE SEPARATOR and U+2029 PARAGRAPH SEPARATOR are
 * NOT in Cc — they are handled later by the whitespace-collapse step.
 *
 * - U+007F (DEL): hard-delete (returns empty string for this char)
 * - Standard whitespace (U+0009 tab, U+000A LF, U+000C FF, U+000D CR):
 *   left intact to be collapsed in a later step.
 * - All other Cc code points: replace with a space so adjacent words don't
 *   merge.
 */
function replaceControls(s: string): string {
  return s.replace(/\p{Cc}/gu, (ch) => {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 0x7f) return ""; // DEL — hard delete
    // Standard whitespace: tab (0x09), LF (0x0a), FF (0x0c), CR (0x0d)
    if (cp === 0x09 || cp === 0x0a || cp === 0x0c || cp === 0x0d) return ch;
    return " "; // all other C0 controls → space
  });
}

/**
 * Sanitize a string for use as a file/directory name.
 *
 * Steps (in order):
 * 1. NFC-normalise
 * 2. Remove/replace control chars (U+0000–U+001F, U+007F)
 * 3. Replace forbidden chars [/\:*?"<>|] with _
 * 4. Collapse whitespace runs to single space
 * 5. Trim
 * 6. Strip trailing [. ] chars
 * 7. If basename (before first dot, case-insensitive) is a Windows reserved
 *    name, prefix with _
 * 8. Truncate to 100 code points
 * 9. If empty, return "Untitled"
 */
export function sanitizeName(name: string): string {
  // 1. NFC-normalise
  let s = name.normalize("NFC");

  // 2. Remove/replace control characters
  s = replaceControls(s);

  // 3. Replace forbidden filesystem chars with _
  s = s.replace(/[/\\:*?"<>|]/g, "_");

  // 4. Collapse whitespace runs to single space
  s = s.replace(/\s+/g, " ");

  // 5. Trim
  s = s.trim();

  // 6. Strip trailing dots and spaces
  s = s.replace(/[. ]+$/, "");

  // 7. Check for Windows reserved basename (part before first dot)
  const dotIndex = s.indexOf(".");
  const basename = dotIndex === -1 ? s : s.slice(0, dotIndex);
  if (WINDOWS_RESERVED.has(basename.toUpperCase())) {
    s = `_${s}`;
  }

  // 8. Truncate to 100 code points
  const codePoints = [...s];
  if (codePoints.length > 100) {
    s = codePoints.slice(0, 100).join("");
  }

  // 9. Fallback
  return s.length === 0 ? "Untitled" : s;
}

/** Create a directory and all parents if they don't exist. */
export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
}

/**
 * Expand a leading `~` or `~/` to the user's home directory.
 * Only expands when the path is exactly `~` or starts with `~/`.
 * All other forms (e.g. `~user`, `/abs`, `rel`) are returned as-is.
 */
export function expandTilde(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return `${homedir()}/${p.slice(2)}`;
  return p;
}

/**
 * Build a sibling `.part-<pid>-<rand>` temp path for `filePath`, matching the
 * naming convention used by {@link atomicWriteFile}. Exposed so streaming
 * writers (e.g. the download util) produce temp files that {@link sweepPartFiles}
 * recognizes and {@link PART_SUFFIX_PATTERN} matches.
 */
export function partFilePath(filePath: string): string {
  const rand = randomBytes(4).toString("hex");
  return join(
    dirname(filePath),
    `${basename(filePath)}.part-${process.pid}-${rand}`,
  );
}

export interface AtomicWriteOptions {
  /** File mode (permission bits) to apply to the output file, e.g. 0o600. */
  mode?: number;
}

/**
 * Write data to filePath atomically. Writes to a sibling .part-<pid>-<rand>
 * file in the same directory, then renames over the destination. On failure,
 * best-effort removes the tmp file before rethrowing.
 *
 * When `options.mode` is provided the tmp file is chmod'd to that mode before
 * the rename so the final file has the requested permissions.
 */
export async function atomicWriteFile(
  filePath: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const rand = randomBytes(4).toString("hex");
  const tmp = join(
    dirname(filePath),
    `${basename(filePath)}.part-${process.pid}-${rand}`,
  );

  try {
    await writeFile(
      tmp,
      data,
      options.mode !== undefined ? { mode: options.mode } : undefined,
    );
    if (options.mode !== undefined) {
      // Belt-and-braces: chmod after write guards against a pre-existing tmp
      // with permissive bits surviving the open() call on some platforms.
      await chmod(tmp, options.mode);
    }
    await rename(tmp, filePath);
  } catch (err) {
    try {
      await unlink(tmp);
    } catch {
      // best-effort cleanup
    }
    throw err;
  }
}

/**
 * Pretty-print value as JSON (2-space indent) and write atomically.
 */
export async function atomicWriteJson(
  filePath: string,
  value: unknown,
  options: AtomicWriteOptions = {},
): Promise<void> {
  await atomicWriteFile(filePath, JSON.stringify(value, null, 2), options);
}
