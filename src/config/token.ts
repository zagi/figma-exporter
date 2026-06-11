import { AuthError, CliError } from "../util/errors.js";
import { redactor } from "../util/log.js";
import { loadConfig } from "./config.js";

/** Base URL for the Figma API. Override with FIGMA_API_BASE env var. */
export function apiBaseUrl(): string {
  return process.env.FIGMA_API_BASE ?? "https://api.figma.com";
}

export interface ResolvedToken {
  token: string;
  source: "env" | "config" | "prompt";
}

export interface ResolveTokenOptions {
  interactive: boolean;
  /** Injected prompt fn — only called when interactive is true and no env/config token. */
  promptToken?: () => Promise<string | symbol>;
}

/**
 * Resolve a Figma token with precedence: FIGMA_TOKEN env → config.token →
 * interactive prompt (if allowed) → error.
 *
 * Always registers the resolved token with the redactor before returning.
 */
export async function resolveToken(
  opts: ResolveTokenOptions,
): Promise<ResolvedToken> {
  // 1. Environment variable
  const envToken = process.env.FIGMA_TOKEN;
  if (envToken && envToken.length > 0) {
    redactor.add(envToken);
    return { token: envToken, source: "env" };
  }

  // 2. Config file
  const config = await loadConfig();
  if (config.token && config.token.length > 0) {
    redactor.add(config.token);
    return { token: config.token, source: "config" };
  }

  // 3. Interactive prompt
  if (opts.interactive && opts.promptToken) {
    const result = await opts.promptToken();
    if (typeof result === "symbol") {
      // Clack cancel symbol — treat as abort
      throw new AuthError(
        "no token; set FIGMA_TOKEN or run figma-exporter login",
      );
    }
    const token = result.trim();
    if (token.length === 0) {
      throw new AuthError(
        "no token; set FIGMA_TOKEN or run figma-exporter login",
      );
    }
    redactor.add(token);
    return { token, source: "prompt" };
  }

  throw new AuthError("no token; set FIGMA_TOKEN or run figma-exporter login");
}

export interface FigmaUserInfo {
  handle: string;
  email?: string;
}

/**
 * Validate a token against the Figma /v1/me endpoint.
 * Returns handle (and optional email) on success.
 * Throws AuthError for 401/403, CliError for other failures.
 */
export async function validateToken(token: string): Promise<FigmaUserInfo> {
  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl()}/v1/me`, {
      headers: { "X-Figma-Token": token },
    });
  } catch (err) {
    throw new CliError(
      redactor.redact(
        `network error contacting Figma API: ${err instanceof Error ? err.message : String(err)}`,
      ),
      1,
    );
  }

  if (response.status === 401 || response.status === 403) {
    throw new AuthError(
      "invalid or expired token — create a new one and run `figma-exporter login` (or set FIGMA_TOKEN)",
    );
  }

  if (!response.ok) {
    throw new CliError(
      `Figma API returned unexpected status ${response.status}`,
      1,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new CliError("Figma API returned non-JSON response", 1);
  }

  if (typeof body !== "object" || body === null) {
    throw new CliError("Figma API returned unexpected response shape", 1);
  }

  const obj = body as Record<string, unknown>;
  const handle = typeof obj.handle === "string" ? obj.handle : "(unknown)";
  const email = typeof obj.email === "string" ? obj.email : undefined;

  return { handle, email };
}
