import { mkdtemp, rm } from "node:fs/promises";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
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

  it("returns 3 for no args when non-interactive with no token", async () => {
    // No args → the default export command. With no TTY and no token, it
    // resolves the token non-interactively, finds none, and exits 3 (AuthError).
    let tmpDir: string | undefined;
    let savedXdg: string | undefined;
    let savedToken: string | undefined;
    const stderr: string[] = [];
    const writeStdout = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(noop);
    const writeStderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: string | Uint8Array) => {
        stderr.push(chunk.toString());
        return true;
      });
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      tmpDir = await mkdtemp(join(tmpdir(), "fe-cli-noargs-"));
      savedXdg = process.env.XDG_CONFIG_HOME;
      savedToken = process.env.FIGMA_TOKEN;
      process.env.XDG_CONFIG_HOME = tmpDir;
      delete process.env.FIGMA_TOKEN;

      const code = await runCli([]);
      expect(code).toBe(3);
      // The actionable AuthError message must reach stderr (not be swallowed):
      // a silent exit-3 leaves the user with no idea what to do next.
      const out = stderr.join("");
      expect(out).toContain("error:");
      expect(out).toMatch(/FIGMA_TOKEN|login/);
    } finally {
      writeStdout.mockRestore();
      writeStderr.mockRestore();
      consoleLog.mockRestore();
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdg;
      if (savedToken === undefined) delete process.env.FIGMA_TOKEN;
      else process.env.FIGMA_TOKEN = savedToken;
      if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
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

describe("runCli login — FIGMA_TOKEN + non-TTY + in-process Figma API stub", () => {
  let server: http.Server;
  let baseUrl: string;

  // Start an in-process HTTP server that mimics the Figma /v1/me endpoint.
  // The server is shared across tests in this describe block.
  const startServer = (): Promise<{ server: http.Server; baseUrl: string }> =>
    new Promise((resolve) => {
      const s = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ handle: "ci-bot", email: "ci@example.com" }));
      });
      s.listen(0, "127.0.0.1", () => {
        const addr = s.address() as { port: number };
        resolve({ server: s, baseUrl: `http://127.0.0.1:${addr.port}` });
      });
    });

  afterAll(
    () =>
      new Promise<void>((resolve) => {
        if (server) {
          server.close(() => resolve());
        } else {
          resolve();
        }
      }),
  );

  it("returns 0 and logs handle when FIGMA_TOKEN set and stdin is non-TTY", async () => {
    ({ server, baseUrl } = await startServer());

    let tmpDir: string | undefined;
    let savedXdg: string | undefined;
    let savedToken: string | undefined;
    let savedApiBase: string | undefined;

    try {
      tmpDir = await mkdtemp(join(tmpdir(), "fe-cli-envtoken-"));
      savedXdg = process.env.XDG_CONFIG_HOME;
      savedToken = process.env.FIGMA_TOKEN;
      savedApiBase = process.env.FIGMA_API_BASE;

      process.env.XDG_CONFIG_HOME = tmpDir;
      process.env.FIGMA_TOKEN = "ci-integration-test-token-abc123";
      process.env.FIGMA_API_BASE = baseUrl;

      // Capture console.log output (performLogin uses it in non-interactive mode)
      const logOutput: string[] = [];
      const consoleSpy = vi
        .spyOn(console, "log")
        .mockImplementation((...args: unknown[]) => {
          logOutput.push(args.join(" "));
        });

      try {
        const code = await runCli(["login"]);
        expect(code).toBe(0);
        // The output should mention the handle returned by the stub
        expect(logOutput.some((line) => line.includes("ci-bot"))).toBe(true);
      } finally {
        consoleSpy.mockRestore();
      }
    } finally {
      if (savedXdg === undefined) {
        delete process.env.XDG_CONFIG_HOME;
      } else {
        process.env.XDG_CONFIG_HOME = savedXdg;
      }
      if (savedToken === undefined) {
        delete process.env.FIGMA_TOKEN;
      } else {
        process.env.FIGMA_TOKEN = savedToken;
      }
      if (savedApiBase === undefined) {
        delete process.env.FIGMA_API_BASE;
      } else {
        process.env.FIGMA_API_BASE = savedApiBase;
      }
      if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
