import { mkdtemp, rm } from "node:fs/promises";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import {
  apiBaseUrl,
  resolveToken,
  validateToken,
} from "../src/config/token.js";

// ---------------------------------------------------------------------------
// apiBaseUrl
// ---------------------------------------------------------------------------
describe("apiBaseUrl", () => {
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.FIGMA_API_BASE;
  });

  afterEach(() => {
    if (saved === undefined) {
      delete process.env.FIGMA_API_BASE;
    } else {
      process.env.FIGMA_API_BASE = saved;
    }
  });

  it("returns default Figma URL when env not set", () => {
    delete process.env.FIGMA_API_BASE;
    expect(apiBaseUrl()).toBe("https://api.figma.com");
  });

  it("uses FIGMA_API_BASE when set", () => {
    process.env.FIGMA_API_BASE = "http://localhost:9999";
    expect(apiBaseUrl()).toBe("http://localhost:9999");
  });
});

// ---------------------------------------------------------------------------
// resolveToken
// ---------------------------------------------------------------------------
describe("resolveToken", () => {
  let tmpDir: string;
  let savedXdg: string | undefined;
  let savedFigmaToken: string | undefined;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "fe-token-"));
    savedXdg = process.env.XDG_CONFIG_HOME;
    savedFigmaToken = process.env.FIGMA_TOKEN;
    process.env.XDG_CONFIG_HOME = tmpDir;
    delete process.env.FIGMA_TOKEN;
  });

  afterEach(async () => {
    if (savedXdg === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = savedXdg;
    }
    if (savedFigmaToken === undefined) {
      delete process.env.FIGMA_TOKEN;
    } else {
      process.env.FIGMA_TOKEN = savedFigmaToken;
    }
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("prefers FIGMA_TOKEN env over config token", async () => {
    // Save a config token
    const { saveConfig } = await import("../src/config/config.js");
    await saveConfig({ version: 1, token: "config-token-12345678" });

    process.env.FIGMA_TOKEN = "env-token-abcdefgh";
    const result = await resolveToken({ interactive: false });
    expect(result.source).toBe("env");
    expect(result.token).toBe("env-token-abcdefgh");
  });

  it("falls back to config token when env not set", async () => {
    const { saveConfig } = await import("../src/config/config.js");
    await saveConfig({ version: 1, token: "config-token-87654321" });

    const result = await resolveToken({ interactive: false });
    expect(result.source).toBe("config");
    expect(result.token).toBe("config-token-87654321");
  });

  it("throws AuthError exit 3 when no token and non-interactive", async () => {
    await expect(resolveToken({ interactive: false })).rejects.toMatchObject({
      name: "AuthError",
      exitCode: 3,
    });
  });

  it("prompts when interactive and no token available", async () => {
    const result = await resolveToken({
      interactive: true,
      promptToken: async () => "prompted-token-9999",
    });
    expect(result.source).toBe("prompt");
    expect(result.token).toBe("prompted-token-9999");
  });

  it("throws AuthError when interactive but cancel symbol returned", async () => {
    await expect(
      resolveToken({
        interactive: true,
        promptToken: async () => Symbol("cancel"),
      }),
    ).rejects.toMatchObject({ name: "AuthError", exitCode: 3 });
  });
});

// ---------------------------------------------------------------------------
// validateToken — in-process HTTP server
// ---------------------------------------------------------------------------
describe("validateToken", () => {
  let server: http.Server;
  let baseUrl: string;
  let savedApiBase: string | undefined;

  // Response to send next request
  let nextStatus = 200;
  let nextBody: unknown = { handle: "testuser", email: "test@example.com" };

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server = http.createServer((_req, res) => {
        res.writeHead(nextStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify(nextBody));
      });
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  beforeEach(() => {
    savedApiBase = process.env.FIGMA_API_BASE;
    process.env.FIGMA_API_BASE = baseUrl;
    nextStatus = 200;
    nextBody = { handle: "testuser", email: "test@example.com" };
  });

  afterEach(() => {
    if (savedApiBase === undefined) {
      delete process.env.FIGMA_API_BASE;
    } else {
      process.env.FIGMA_API_BASE = savedApiBase;
    }
  });

  it("returns handle and email on 200", async () => {
    const info = await validateToken("valid-token");
    expect(info.handle).toBe("testuser");
    expect(info.email).toBe("test@example.com");
  });

  it("tolerates missing email field", async () => {
    nextBody = { handle: "nomail" };
    const info = await validateToken("valid-token");
    expect(info.handle).toBe("nomail");
    expect(info.email).toBeUndefined();
  });

  it("throws AuthError on 401", async () => {
    nextStatus = 401;
    nextBody = { err: "Unauthorized" };
    await expect(validateToken("bad-token")).rejects.toMatchObject({
      name: "AuthError",
      exitCode: 3,
    });
  });

  it("throws AuthError on 403", async () => {
    nextStatus = 403;
    nextBody = { err: "Forbidden" };
    await expect(validateToken("bad-token")).rejects.toMatchObject({
      name: "AuthError",
      exitCode: 3,
    });
  });

  it("throws CliError on 500", async () => {
    nextStatus = 500;
    nextBody = { err: "Internal Server Error" };
    await expect(validateToken("any-token")).rejects.toMatchObject({
      name: "CliError",
    });
  });

  it("uses (unknown) when handle is missing from response", async () => {
    nextBody = {};
    const info = await validateToken("any-token");
    expect(info.handle).toBe("(unknown)");
  });
});
