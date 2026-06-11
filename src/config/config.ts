import { chmod, mkdir, readFile, stat } from "node:fs/promises";
import { CliError } from "../util/errors.js";
import { atomicWriteFile } from "../util/fs.js";
import { redactor } from "../util/log.js";
import { configDir, configFilePath } from "./paths.js";

export interface TeamRef {
  id: string;
  name: string;
}

export interface Config {
  version: 1;
  token?: string;
  teams?: TeamRef[];
}

function isTeamRef(v: unknown): v is TeamRef {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as Record<string, unknown>).id === "string" &&
    typeof (v as Record<string, unknown>).name === "string"
  );
}

// isConfig intentionally ignores unknown keys — forward-compat: future versions
// may add fields; older builds should still load and round-trip without error.
function isConfig(v: unknown): v is Config {
  if (typeof v !== "object" || v === null) return false;
  const obj = v as Record<string, unknown>;
  if (obj.version !== 1) return false;
  if (obj.token !== undefined && typeof obj.token !== "string") return false;
  if (obj.teams !== undefined) {
    if (!Array.isArray(obj.teams)) return false;
    if (!obj.teams.every(isTeamRef)) return false;
  }
  return true;
}

/** Load config from disk. Missing file returns default. Corrupt file throws. */
export async function loadConfig(): Promise<Config> {
  const filePath = configFilePath();

  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1 };
    }
    throw err;
  }

  // Warn if permissions are too open (any group/other bits set)
  try {
    const info = await stat(filePath);
    if (info.mode & 0o077) {
      process.stderr.write(
        `warning: config file permissions are too open; run chmod 600 ${filePath}\n`,
      );
    }
  } catch {
    // best-effort — don't block config load
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CliError(`config corrupt at ${filePath}; fix or delete it`, 2);
  }

  if (!isConfig(parsed)) {
    throw new CliError(`config corrupt at ${filePath}; fix or delete it`, 2);
  }

  if (parsed.token) {
    redactor.add(parsed.token);
  }

  return parsed;
}

/** Persist config to disk. Ensures configDir exists at mode 0700, writes with mode 0600. */
export async function saveConfig(config: Config): Promise<void> {
  const dir = configDir();
  const filePath = configFilePath();

  // Ensure the directory exists with mode 0700
  await mkdir(dir, { recursive: true, mode: 0o700 });

  // Enforce 0700 on the dir even if it already existed
  try {
    await chmod(dir, 0o700);
  } catch {
    // best-effort — directory might be owned by another user on shared systems
  }

  // Write atomically with file mode 0600
  await atomicWriteFile(filePath, JSON.stringify(config, null, 2), {
    mode: 0o600,
  });
}
