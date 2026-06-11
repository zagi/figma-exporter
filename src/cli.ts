#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Command, CommanderError } from "commander";
import { registerExportCommand } from "./commands/export.js";
import { registerLoginCommand } from "./commands/login.js";
import { registerLogoutCommand } from "./commands/logout.js";
import { CancelledError, CliError, DiscoveryError } from "./util/errors.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version: string };

/** Build and return the Commander program (without parsing). */
export function createProgram(): Command {
  const program = new Command();

  program
    .name("figma-exporter")
    .description(
      "Export Figma teams → projects → files: metadata, thumbnails, JSON, " +
        "PDF, image assets, and the true .fig binary.\n" +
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

  // Worked examples after the option list — the fastest way for a first-time
  // user to copy a working invocation, and for a scripter to see the unattended
  // shape. Exit-code legend included so CI authors know what to branch on.
  program.addHelpText(
    "after",
    [
      "",
      "Examples:",
      "  # Interactive wizard (token → teams → pick files → export):",
      "  $ figma-exporter",
      "",
      "  # Unattended: export every file of a team, accept all defaults:",
      "  $ figma-exporter --yes --team https://www.figma.com/files/team/123/Acme",
      "",
      "  # One team, skip PDFs, bundle the result into a .zip:",
      "  $ figma-exporter --yes --team 123456789 --no-pdf --zip --out ./acme",
      "",
      "  # A single file by URL, including its true .fig binary:",
      "  $ figma-exporter login --browser   # one-time: sign in for .fig",
      "  $ figma-exporter --yes --file https://www.figma.com/design/ABC123/Home --fig",
      "",
      "Exit codes: 0 success · 1 some files failed · 2 usage/config error · " +
        "3 auth (no/invalid token) · 130 interrupted (Ctrl-C).",
    ].join("\n"),
  );

  return program;
}

/**
 * Parse `argv` (user-args style, i.e. without node/script prefix) and return
 * the appropriate exit code without calling `process.exit()`.
 */
export async function runCli(argv: string[]): Promise<number> {
  const program = createProgram();

  // Parse, then translate any thrown error into a process exit code. Commander
  // prints its OWN usage/unknown-option text (the CommanderError branch below
  // only maps the code); every other error class gets a one-line `error: …`
  // written to stderr here so a piped/unattended run is never silent.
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
      // The headline message first, then each per-ref warning, so a piped run
      // explains both WHAT failed and WHY (e.g. a 403 per team).
      process.stderr.write(`error: ${err.message}\n`);
      for (const w of err.warnings) {
        process.stderr.write(`discovery: ${w}\n`);
      }
      return err.exitCode;
    }
    if (err instanceof CliError) {
      // CancelledError already drew its own clack cancel frame on the
      // interactive path (and a bare "cancelled" line adds nothing on the
      // non-interactive one), so it's the one CliError we stay silent for.
      // Every other CliError (AuthError "no token…", a bad --rpm, "no teams
      // configured", a fatal zip/disk-full failure) carries the ONLY actionable
      // text the user gets — without this line those exits were silent.
      if (!(err instanceof CancelledError)) {
        process.stderr.write(`error: ${err.message}\n`);
      }
      return err.exitCode;
    }
    // Anything that isn't a CliError is an unexpected/internal fault — surface a
    // best-effort message rather than exiting 1 with no explanation at all.
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`error: ${msg}\n`);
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
