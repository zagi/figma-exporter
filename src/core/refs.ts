/**
 * Pure ref-parsing utilities — no I/O, no side effects.
 *
 * A "ref" is anything a user might supply to identify a Figma resource:
 *  - A raw team id (all-numeric, 5–25 chars)
 *  - A team URL
 *  - A raw file key (alphanumeric, 15–128 chars, NOT all-numeric)
 *  - A file / design / board / slides URL
 *  - A branch URL (returns the branch key, not the main file key)
 */

/** Numeric-only team id: 5–25 digits. */
const TEAM_ID_RE = /^\d{5,25}$/;

/**
 * Match a team URL: https?://(www.)?figma.com/files/team/{id}[/...]
 * Capture group 1 = team id.
 */
const TEAM_URL_RE =
  /^https?:\/\/(?:www\.)?figma\.com\/files\/team\/(\d{5,25})(?:[/?#].*)?$/i;

/**
 * Raw file key: 15–128 chars, letters and digits only, NOT all-numeric
 * (all-numeric would be confused with a team id).
 */
const FILE_KEY_RE = /^[A-Za-z0-9]{15,128}$/;

/**
 * Match a file/design/board/slides/branch URL.
 * Capture groups:
 *   1 = file key  (main file)
 *   2 = branch key (present only for /branch/{branchKey} URLs)
 */
const FILE_URL_RE =
  /^https?:\/\/(?:www\.)?figma\.com\/(?:file|design|board|slides)\/([A-Za-z0-9]{15,128})(?:\/[^?#]*)?(?:[?#].*)?$/i;

/**
 * Within a matched file URL, detect the /branch/{branchKey} segment.
 * Capture group 1 = branch key.
 */
const BRANCH_PATH_RE = /\/branch\/([A-Za-z0-9]{15,128})(?:\/|$)/i;

/**
 * Parse a team ref.
 *
 * Accepts:
 *  - Raw numeric team id (all digits, 5–25 chars)
 *  - Team URL: https?://(www.)?figma.com/files/team/{id}[/...]
 *
 * Trims surrounding whitespace. Returns the team id string, or null if the
 * input does not match any accepted form.
 */
export function parseTeamRef(input: string): string | null {
  const s = input.trim();
  if (!s) return null;

  // Raw numeric id
  if (TEAM_ID_RE.test(s)) return s;

  // Team URL
  const m = TEAM_URL_RE.exec(s);
  if (m) return m[1] ?? null;

  return null;
}

/**
 * Parse a file ref.
 *
 * Accepts:
 *  - Raw file key ([A-Za-z0-9]{15,128}, NOT all-digits — all-digits are team ids)
 *  - URLs with path segment /file/, /design/, /board/, or /slides/
 *  - Branch URLs (/branch/{branchKey}) → returns the BRANCH key (a branch is
 *    its own openable file in the Figma API)
 *
 * Trims surrounding whitespace. Returns the file key string, or null.
 */
export function parseFileRef(input: string): string | null {
  const s = input.trim();
  if (!s) return null;

  // Raw key: alphanumeric, 15–128, must NOT be all-digits (that's a team id).
  // Use unconditional all-digits check to reject any all-digit string, not just 5–25.
  if (FILE_KEY_RE.test(s) && !/^\d+$/.test(s)) return s;

  // URL
  const m = FILE_URL_RE.exec(s);
  if (m) {
    const fileKey = m[1] ?? null;
    if (!fileKey) return null;

    // Check for a branch path — branch key takes precedence
    const path = new URL(s).pathname;
    const bm = BRANCH_PATH_RE.exec(path);
    if (bm) return bm[1] ?? null;

    return fileKey;
  }

  return null;
}

/**
 * One-line human-readable hint used in error messages when a ref could not be
 * parsed.
 */
export function describeRefFormats(): string {
  return (
    "expected a team URL like https://www.figma.com/files/team/123456789/... or a numeric team id, " +
    "or a file URL like https://www.figma.com/design/ABCdef1234567890/... or a raw file key"
  );
}
