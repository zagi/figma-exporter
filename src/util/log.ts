export interface Redactor {
  add(secret: string): void;
  redact(text: string): string;
}

/**
 * Create a redactor that replaces registered secrets (length >= 8) with `***`
 * and strips query strings from URLs.
 *
 * Secrets are matched as raw substrings (no word-boundary anchoring). This is
 * intentional: tokens can appear inside JSON strings, URL paths, or other
 * structured text where word boundaries are meaningless.
 *
 * Registered secrets are sorted by length DESCENDING before each redact pass
 * so that longer secrets are replaced first. This prevents fragment leaks when
 * one secret is a substring or prefix of another — the longer value is fully
 * masked before the shorter one is considered.
 *
 * @param secrets - Initial secrets to register.
 */
export function createRedactor(secrets: Iterable<string>): Redactor {
  const registered: string[] = [];

  function add(secret: string): void {
    if (secret.length >= 8) {
      registered.push(secret);
    }
  }

  function redact(text: string): string {
    let result = text;

    // Sort longest first so overlapping secrets don't leave fragments.
    const sorted = [...registered].sort((a, b) => b.length - a.length);

    // Replace each registered secret
    for (const secret of sorted) {
      // Escape for use in regex
      const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      result = result.replace(new RegExp(escaped, "g"), "***");
    }

    // Strip query strings from URLs — replace everything after ? up to the
    // next whitespace or closing delimiter so S3 signed URLs never leak.
    // Terminators include: whitespace, quotes (" ' `), parens, angle brackets
    // (< >), backtick, and comma so Markdown/HTML link contexts are covered.
    result = result.replace(
      /(https?:\/\/[^\s"'`)<>,]+)\?[^\s"'`)<>,]+/g,
      "$1?[redacted]",
    );

    return result;
  }

  // Register initial secrets
  for (const s of secrets) {
    add(s);
  }

  return { add, redact };
}

/** Module-level singleton redactor. */
export const redactor: Redactor = createRedactor([]);
