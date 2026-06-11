import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** Matches the .part-<pid>-<rand> suffix used for atomic writes. */
export const PART_SUFFIX_PATTERN: RegExp = /\.part-\d+-[a-z0-9]+$/;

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
 * Replace control characters in a string:
 * - U+007F (DEL): hard-delete (returns empty string for this char)
 * - U+0000–U+001F excluding standard whitespace (U+0009 tab, U+000A LF,
 *   U+000C FF, U+000D CR): replace with a space so adjacent words don't merge.
 * Standard whitespace is left intact to be collapsed in a later step.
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
 * Write data to filePath atomically. Writes to a sibling .part-<pid>-<rand>
 * file in the same directory, then renames over the destination. On failure,
 * best-effort removes the tmp file before rethrowing.
 */
export async function atomicWriteFile(
  filePath: string,
  data: string | Uint8Array,
): Promise<void> {
  const rand = Math.random().toString(36).slice(2, 8).padEnd(6, "0");
  const tmp = join(
    dirname(filePath),
    `${basename(filePath)}.part-${process.pid}-${rand}`,
  );

  try {
    await writeFile(tmp, data);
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
): Promise<void> {
  await atomicWriteFile(filePath, JSON.stringify(value, null, 2));
}
