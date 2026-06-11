export interface Redactor {
  add(secret: string): void;
  redact(text: string): string;
}

/**
 * Create a redactor that replaces registered secrets (length >= 8) with `***`
 * and strips query strings from URLs.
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

    // Replace each registered secret
    for (const secret of registered) {
      // Escape for use in regex
      const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      result = result.replace(new RegExp(escaped, "g"), "***");
    }

    // Strip query strings from URLs — replace everything after ? up to the
    // next whitespace or closing delimiter so S3 signed URLs never leak.
    result = result.replace(
      /(https?:\/\/[^\s"')]+)\?[^\s"')]+/g,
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
