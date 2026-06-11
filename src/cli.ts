#!/usr/bin/env node
import { createRequire } from "node:module";
import { Command } from "commander";
import { CliError } from "./util/errors.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version: string };

const program = new Command();

program
  .name("figma-exporter")
  .description(
    "Export Figma teams → projects → files: .fig, PDF, thumbnails, assets, JSON",
  )
  .version(pkg.version)
  .action(() => {
    console.log(
      "Interactive export wizard is not implemented yet (coming in later phases).",
    );
    process.exitCode = 0;
  });

try {
  await program.parseAsync(process.argv);
} catch (err) {
  if (err instanceof CliError) {
    process.exitCode = err.exitCode;
  } else {
    process.exitCode = 1;
  }
}
