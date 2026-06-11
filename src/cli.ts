#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Command, CommanderError } from "commander";
import { registerExportCommand } from "./commands/export.js";
import { registerLoginCommand } from "./commands/login.js";
import { registerLogoutCommand } from "./commands/logout.js";
import { CliError, DiscoveryError } from "./util/errors.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version: string };

/** Build and return the Commander program (without parsing). */
export function createProgram(): Command {
  const program = new Command();

  program
    .name("figma-exporter")
    .description(
      "Export Figma teams → projects → files: PDF, thumbnails, assets, JSON.\n" +
        "Run with no arguments for the interactive wizard, or use flags " +
        "(e.g. --team <url> --yes) for unattended exports.",
    )
    .version(pkg.version)
    // Override commander's default behaviour of calling process.exit() so we
    // can intercept errors and return exit codes instead.
    .exitOverride();

  // The default action (no subcommand) is the real export command.
  registerExportCommand(program);
  registerLoginCommand(program);
  registerLogoutCommand(program);

  return program;
}

/**
 * Parse `argv` (user-args style, i.e. without node/script prefix) and return
 * the appropriate exit code without calling `process.exit()`.
 */
export async function runCli(argv: string[]): Promise<number> {
  const program = createProgram();

  // Suppress commander's own error output during programmatic use so callers
  // can decide whether to print anything.  In production the default output
  // streams are used (see the `else` branch below), so this is only wired up
  // when we detect we're running in test/programmatic mode.
  try {
    await program.parseAsync(argv, { from: "user" });
    return 0;
  } catch (err) {
    if (err instanceof CommanderError) {
      // help / version display → clean exit
      if (
        err.code === "commander.helpDisplayed" ||
        err.code === "commander.version" ||
        err.code === "commander.help"
      ) {
        return 0;
      }
      // Unknown option, excess/missing args, etc. → usage error
      return 2;
    }
    if (err instanceof DiscoveryError) {
      for (const w of err.warnings) {
        process.stderr.write(`discovery: ${w}\n`);
      }
      return err.exitCode;
    }
    if (err instanceof CliError) {
      return err.exitCode;
    }
    return 1;
  }
}

// Entry-point guard — fires only when this file is the process entry point.
// A plain `import.meta.url === pathToFileURL(process.argv[1]).href` check fails
// through bin symlinks (pnpm global link); resolving both sides via realpathSync
// handles that correctly.
const isMain = (() => {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
})();

if (isMain) {
  process.exitCode = await runCli(process.argv.slice(2));
}
