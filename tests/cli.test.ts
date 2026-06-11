import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  it("returns 3 for login when stdin is not a TTY (non-interactive)", async () => {
    // Vitest runs with process.stdin.isTTY === false (non-interactive)
    // so this should throw AuthError with exit code 3
    let tmpDir: string | undefined;
    let savedXdg: string | undefined;
    try {
      tmpDir = await mkdtemp(join(tmpdir(), "fe-cli-login-"));
      savedXdg = process.env.XDG_CONFIG_HOME;
      process.env.XDG_CONFIG_HOME = tmpDir;
      delete process.env.FIGMA_TOKEN;

      const writeStderr = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(noop);
      try {
        const code = await runCli(["login"]);
        expect(code).toBe(3);
      } finally {
        writeStderr.mockRestore();
      }
    } finally {
      if (savedXdg === undefined) {
        delete process.env.XDG_CONFIG_HOME;
      } else {
        process.env.XDG_CONFIG_HOME = savedXdg;
      }
      if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
