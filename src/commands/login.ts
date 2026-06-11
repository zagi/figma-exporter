import type { Command } from "commander";
import { loadConfig, saveConfig } from "../config/config.js";
import { configFilePath } from "../config/paths.js";
import type { FigmaUserInfo } from "../config/token.js";
import { validateToken } from "../config/token.js";
import { AuthError, CliError } from "../util/errors.js";

const MAX_ATTEMPTS = 3;

export interface LoginDeps {
  promptToken: () => Promise<string | symbol>;
  validateFn: (token: string) => Promise<FigmaUserInfo>;
  confirmSave: (message: string) => Promise<boolean | symbol>;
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
 * If FIGMA_TOKEN is set, validates it and reports without prompting.
 * Otherwise prompts up to MAX_ATTEMPTS times, then throws AuthError(3).
 * Throws AuthError with exit 130 on cancel (caller must handle the symbol).
 */
export async function performLogin(deps: LoginDeps): Promise<LoginResult> {
  const envToken = process.env.FIGMA_TOKEN;

  if (envToken && envToken.length > 0) {
    const info = await deps.validateFn(envToken);
    const savePath = configFilePath();
    const save = await deps.confirmSave(
      `Save token to ${savePath}? (file mode 600)`,
    );
    if (typeof save === "symbol") {
      throw new AuthError("cancelled");
    }
    if (save) {
      const existing = await loadConfig();
      await saveConfig({ ...existing, token: envToken });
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

  let lastError: AuthError | undefined;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const raw = await deps.promptToken();
    if (typeof raw === "symbol") {
      // Clack cancel
      throw new AuthError("cancelled");
    }
    const token = raw.trim();
    if (token.length === 0) {
      lastError = new AuthError("empty token");
      continue;
    }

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
      throw new AuthError("cancelled");
    }
    if (save) {
      const existing = await loadConfig();
      await saveConfig({ ...existing, token });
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

/** Register the `login` subcommand on the given Commander program. */
export function registerLoginCommand(program: Command): void {
  program
    .command("login")
    .description("Authenticate with Figma")
    .action(async () => {
      // Non-TTY stdin check
      if (!process.stdin.isTTY) {
        throw new AuthError(
          "login requires an interactive terminal; set FIGMA_TOKEN or pipe a token via stdin is not supported — run figma-exporter login in a TTY",
        );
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

        clack.outro(`Logged in as ${result.handle}`);
      } catch (err) {
        if (err instanceof AuthError && err.message === "cancelled") {
          clack.cancel("Login cancelled.");
          process.exitCode = 130;
          return;
        }
        if (err instanceof AuthError) {
          clack.outro(`Authentication failed: ${err.message}`);
          process.exitCode = err.exitCode;
          return;
        }
        throw err;
      }
    });
}
