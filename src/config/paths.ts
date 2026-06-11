import { homedir } from "node:os";
import { join } from "node:path";

/** Base directory for all figma-exporter config files. */
export function configDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && xdg.length > 0 ? xdg : join(homedir(), ".config");
  return join(base, "figma-exporter");
}

/** Absolute path to the main config file. */
export function configFilePath(): string {
  return join(configDir(), "config.json");
}

/** Absolute path to the browser session file. */
export function sessionFilePath(): string {
  return join(configDir(), "figma-session.json");
}
