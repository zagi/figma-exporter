import type { Command } from "commander";
import { loadConfig, saveConfig } from "../config/config.js";
import { configFilePath, sessionFilePath } from "../config/paths.js";
import type { FigmaUserInfo } from "../config/token.js";
import { validateToken } from "../config/token.js";
import { runBrowserLogin } from "../fig/browser-login.js";
import { AuthError, CancelledError, CliError } from "../util/errors.js";
import { redactor } from "../util/log.js";

const MAX_ATTEMPTS = 3;

/**
 * Persist `token` into the config, preserving every other field (teams, etc.).
 * Shared by {@link performLogin} and the export wizard so the "save a validated
 * token" path lives in exactly one place.
 */
export async function saveToken(token: string): Promise<void> {
  const existing = await loadConfig();
  await saveConfig({ ...existing, token });
}

export interface LoginDeps {
  promptToken: () => Promise<string | symbol>;
  validateFn: (token: string) => Promise<FigmaUserInfo>;
  confirmSave: (message: string) => Promise<boolean | symbol>;
  /** Whether the session is interactive (TTY). Controls prompting behaviour. */
  isInteractive: boolean;
}

export interface LoginResult {
  handle: string;
  email?: string;
  saved: boolean;
  source: "env" | "prompt";
}

/**
 * Pure login logic — no clack, no process.exit. Testable in isolation.
 *
 * If FIGMA_TOKEN is set:
 *   - Registers the token with the redactor before validation.
 *   - Validates it and reports without prompting.
 *   - Interactive only: offers confirmSave.
 *   - Non-interactive: skips the save prompt and prints a note.
 * Otherwise:
 *   - Non-interactive: throws AuthError(3) immediately.
 *   - Interactive: prompts up to MAX_ATTEMPTS times, then throws AuthError(3).
 * Throws CancelledError (exitCode 130) on cancel (symbol from prompt).
 */
export async function performLogin(deps: LoginDeps): Promise<LoginResult> {
  const envToken = process.env.FIGMA_TOKEN?.trim();

  if (envToken && envToken.length > 0) {
    // Register with redactor before validation so any error messages are safe.
    redactor.add(envToken);
    const info = await deps.validateFn(envToken);

    if (!deps.isInteractive) {
      // Non-interactive: env token is sufficient; no save prompt needed.
      console.log(
        `Logged in as ${info.handle} (token from FIGMA_TOKEN env). Env tokens don't need saving.`,
      );
      return {
        handle: info.handle,
        email: info.email,
        saved: false,
        source: "env",
      };
    }

    const savePath = configFilePath();
    const save = await deps.confirmSave(
      `Save token to ${savePath}? (file mode 600)`,
    );
    if (typeof save === "symbol") {
      throw new CancelledError();
    }
    if (save) {
      await saveToken(envToken);
      return {
        handle: info.handle,
        email: info.email,
        saved: true,
        source: "env",
      };
    }
    return {
      handle: info.handle,
      email: info.email,
      saved: false,
      source: "env",
    };
  }

  if (!deps.isInteractive) {
    throw new AuthError(
      "login needs an interactive terminal. Either set FIGMA_TOKEN in the environment, or run `figma-exporter login` in a real terminal (piping a token via stdin is not supported).",
    );
  }

  let lastError: AuthError | undefined;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const raw = await deps.promptToken();
    if (typeof raw === "symbol") {
      // Clack cancel
      throw new CancelledError();
    }
    const token = raw.trim();
    if (token.length === 0) {
      lastError = new AuthError("empty token");
      continue;
    }

    // Register with redactor before validation so any error messages are safe.
    redactor.add(token);

    let info: FigmaUserInfo;
    try {
      info = await deps.validateFn(token);
    } catch (err) {
      if (err instanceof AuthError) {
        lastError = err;
        if (attempt < MAX_ATTEMPTS) {
          continue;
        }
        break;
      }
      throw err;
    }

    const savePath = configFilePath();
    const save = await deps.confirmSave(
      `Save token to ${savePath}? (file mode 600)`,
    );
    if (typeof save === "symbol") {
      throw new CancelledError();
    }
    if (save) {
      await saveToken(token);
      return {
        handle: info.handle,
        email: info.email,
        saved: true,
        source: "prompt",
      };
    }
    return {
      handle: info.handle,
      email: info.email,
      saved: false,
      source: "prompt",
    };
  }

  throw (
    lastError ??
    new AuthError("no token; set FIGMA_TOKEN or run figma-exporter login")
  );
}

/** Whether a PAT is already available (env or saved config). */
async function hasUsableToken(): Promise<boolean> {
  if (process.env.FIGMA_TOKEN && process.env.FIGMA_TOKEN.trim().length > 0) {
    return true;
  }
  try {
    const config = await loadConfig();
    return typeof config.token === "string" && config.token.length > 0;
  } catch {
    return false;
  }
}

/** Register the `login` subcommand on the given Commander program. */
export function registerLoginCommand(program: Command): void {
  program
    .command("login")
    .description("Authenticate with Figma")
    .option(
      "--browser",
      "also sign in to figma.com in a browser window (enables `--fig` .fig downloads)",
    )
    .action(async (flags: { browser?: boolean }) => {
      const isInteractive = Boolean(process.stdin.isTTY);
      const wantBrowser = flags.browser === true;

      // If no env token and not interactive, bail immediately with guidance —
      // UNLESS --browser was requested with a token already saved, in which case
      // the browser flow is standalone (the browser window IS the interaction).
      if (!process.env.FIGMA_TOKEN && !isInteractive) {
        if (wantBrowser && (await hasUsableToken())) {
          await runBrowserLogin({ sessionPath: sessionFilePath() });
          return;
        }
        throw new AuthError(
          "login needs an interactive terminal. Either set FIGMA_TOKEN in the environment, or run `figma-exporter login` in a real terminal (piping a token via stdin is not supported).",
        );
      }

      // Non-interactive with env token: performLogin handles it without clack.
      if (!isInteractive) {
        await performLogin({
          promptToken: async () => {
            throw new AuthError("should not prompt in non-interactive mode");
          },
          validateFn: async (token: string) => validateToken(token),
          confirmSave: async () => false,
          isInteractive: false,
        });
        if (wantBrowser) {
          await runBrowserLogin({ sessionPath: sessionFilePath() });
        }
        return;
      }

      // Lazy-load clack so the module can be imported in tests without a TTY
      const clack = await import("@clack/prompts");

      clack.intro("figma-exporter login");

      if (process.env.FIGMA_TOKEN) {
        clack.note(
          "FIGMA_TOKEN is set in the environment. Validating it now.",
          "env token detected",
        );
      } else {
        clack.note(
          [
            "Create a personal access token at:",
            "  figma.com → Settings → Security → Personal access tokens",
            "",
            "Required scopes:",
            "  • File content (read)",
            "  • File metadata (read)",
            "  • Projects (read)",
            "  • Current user (read)",
          ].join("\n"),
          "before you begin",
        );
      }

      try {
        const result = await performLogin({
          promptToken: async () => {
            return clack.password({
              message: "Paste your Figma personal access token",
            });
          },
          validateFn: async (token: string) => {
            let info: FigmaUserInfo | undefined;
            let err: unknown;
            await clack.tasks([
              {
                title: "Validating token…",
                task: async () => {
                  try {
                    info = await validateToken(token);
                  } catch (e) {
                    err = e;
                  }
                  return info ? `Validated as ${info.handle}` : "Failed";
                },
              },
            ]);
            if (err) throw err;
            if (!info) {
              throw new CliError("token validation produced no result", 1);
            }
            return info;
          },
          confirmSave: async (message: string) => {
            return clack.confirm({ message });
          },
          isInteractive: true,
        });

        if (result.source === "env") {
          clack.note(
            "Env tokens don't need saving — export FIGMA_TOKEN to skip prompts.",
            "env token",
          );
        } else if (!result.saved) {
          clack.note(
            "Token not saved. Export FIGMA_TOKEN to skip prompts next time.",
            "not saved",
          );
        }

        // --browser: also capture a figma.com browser session (for `--fig`).
        if (wantBrowser) {
          clack.note(
            "A browser window will open so you can sign in to figma.com for .fig downloads.",
            "browser login",
          );
          await runBrowserLogin({ sessionPath: sessionFilePath() });
        }

        clack.outro(`Logged in as ${result.handle}`);
      } catch (err) {
        if (err instanceof CancelledError) {
          clack.cancel("Login cancelled.");
          throw err;
        }
        if (err instanceof AuthError) {
          clack.outro(`Authentication failed: ${err.message}`);
          throw err;
        }
        throw err;
      }
    });
}
