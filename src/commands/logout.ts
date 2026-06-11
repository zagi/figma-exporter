import { unlink } from "node:fs/promises";
import type { Command } from "commander";
import { loadConfig, saveConfig } from "../config/config.js";
import { sessionFilePath } from "../config/paths.js";

export interface LogoutResult {
  removedToken: boolean;
  removedSession: boolean;
}

/**
 * Pure logout logic — no clack, no process.exit. Testable in isolation.
 *
 * - Removes token from config (preserves teams and other fields).
 * - Removes session file if present.
 * - Never errors if files are absent.
 */
export async function performLogout(): Promise<LogoutResult> {
  let removedToken = false;
  let removedSession = false;

  // Remove token from config
  try {
    const config = await loadConfig();
    if (config.token !== undefined) {
      const { token: _removed, ...rest } = config;
      await saveConfig(rest as typeof config);
      removedToken = true;
    }
  } catch {
    // Config missing or unreadable — nothing to remove
  }

  // Remove session file
  try {
    await unlink(sessionFilePath());
    removedSession = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      // Unexpected error — surface it
      throw err;
    }
  }

  return { removedToken, removedSession };
}

/** Register the `logout` subcommand on the given Commander program. */
export function registerLogoutCommand(program: Command): void {
  program
    .command("logout")
    .description("Remove stored Figma credentials")
    .action(async () => {
      const result = await performLogout();

      if (!result.removedToken && !result.removedSession) {
        console.log("nothing to remove");
        return;
      }

      if (result.removedToken) {
        console.log("token removed from config");
      }
      if (result.removedSession) {
        console.log("browser session removed");
      }
    });
}
