import { describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";

// Suppress commander's stderr noise (unknown option messages, etc.) in tests.
// We can't use program.configureOutput here because runCli creates a new
// program internally, so we silence the process stderr write instead.
const noop = (): boolean => true;

describe("runCli exit codes", () => {
  it("returns 0 for --version", async () => {
    const writeStderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(noop);
    const writeStdout = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(noop);
    try {
      const code = await runCli(["--version"]);
      expect(code).toBe(0);
    } finally {
      writeStderr.mockRestore();
      writeStdout.mockRestore();
    }
  });

  it("returns 2 for unknown option --nope", async () => {
    const writeStderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(noop);
    try {
      const code = await runCli(["--nope"]);
      expect(code).toBe(2);
    } finally {
      writeStderr.mockRestore();
    }
  });

  it("returns 2 for unknown subcommand bogus", async () => {
    const writeStderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(noop);
    try {
      const code = await runCli(["bogus"]);
      expect(code).toBe(2);
    } finally {
      writeStderr.mockRestore();
    }
  });

  it("returns 0 for no args (interactive wizard placeholder)", async () => {
    const writeStdout = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(noop);
    // console.log goes through process.stdout
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const code = await runCli([]);
      expect(code).toBe(0);
    } finally {
      writeStdout.mockRestore();
      consoleLog.mockRestore();
    }
  });
});
