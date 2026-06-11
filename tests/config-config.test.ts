import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, saveConfig } from "../src/config/config.js";

let tmpDir: string;
let savedXdg: string | undefined;

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), "fe-config-"));
  savedXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = tmpDir;
});

afterEach(async () => {
  if (savedXdg === undefined) {
    delete process.env.XDG_CONFIG_HOME;
  } else {
    process.env.XDG_CONFIG_HOME = savedXdg;
  }
  await rm(tmpDir, { recursive: true, force: true });
});

describe("loadConfig", () => {
  it("returns {version:1} when config file is missing", async () => {
    const config = await loadConfig();
    expect(config).toEqual({ version: 1 });
  });

  it("throws CliError exit 2 for corrupt JSON", async () => {
    const dir = join(tmpDir, "figma-exporter");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "config.json"), "{ NOT VALID JSON }", "utf8");
    await expect(loadConfig()).rejects.toMatchObject({
      name: "CliError",
      exitCode: 2,
      message: expect.stringContaining("config corrupt"),
    });
  });

  it("throws CliError exit 2 for wrong shape (token is number)", async () => {
    const dir = join(tmpDir, "figma-exporter");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({ version: 1, token: 123 }),
      "utf8",
    );
    await expect(loadConfig()).rejects.toMatchObject({
      name: "CliError",
      exitCode: 2,
      message: expect.stringContaining("config corrupt"),
    });
  });

  it("throws CliError exit 2 for wrong version", async () => {
    const dir = join(tmpDir, "figma-exporter");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({ version: 2 }),
      "utf8",
    );
    await expect(loadConfig()).rejects.toMatchObject({
      name: "CliError",
      exitCode: 2,
    });
  });

  it("loads a valid config with token and teams", async () => {
    const dir = join(tmpDir, "figma-exporter");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({
        version: 1,
        token: "tok-abc123xyz",
        teams: [{ id: "t1", name: "My Team" }],
      }),
      "utf8",
    );
    const config = await loadConfig();
    expect(config.version).toBe(1);
    expect(config.token).toBe("tok-abc123xyz");
    expect(config.teams).toEqual([{ id: "t1", name: "My Team" }]);
  });

  it("registers token with the redactor singleton", async () => {
    const dir = join(tmpDir, "figma-exporter");
    await mkdir(dir, { recursive: true });
    const secret = "secret-token-12345678";
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({ version: 1, token: secret }),
      "utf8",
    );
    // Use a fresh redactor to verify the singleton gets the token registered
    // We'll import the singleton redactor and verify it masks the token
    const { redactor } = await import("../src/util/log.js");
    await loadConfig();
    expect(redactor.redact(`Bearer ${secret}`)).toBe("Bearer ***");
  });

  it("warns on stderr when config-file permissions are too open (group/other bits set)", async () => {
    const dir = join(tmpDir, "figma-exporter");
    await mkdir(dir, { recursive: true });
    const filePath = join(dir, "config.json");
    await writeFile(filePath, JSON.stringify({ version: 1 }), "utf8");
    // Loosen permissions so the stat() check (mode & 0o077) fires.
    await chmod(filePath, 0o644);

    const writes: string[] = [];
    const spy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: string | Uint8Array): boolean => {
        writes.push(String(chunk));
        return true;
      });
    try {
      const config = await loadConfig();
      // The config still loads successfully — the warning never blocks.
      expect(config.version).toBe(1);
    } finally {
      spy.mockRestore();
    }
    const out = writes.join("");
    expect(out).toContain("permissions are too open");
    expect(out).toContain("chmod 600");
  });

  it("does NOT warn when config-file permissions are 0600", async () => {
    const dir = join(tmpDir, "figma-exporter");
    await mkdir(dir, { recursive: true });
    const filePath = join(dir, "config.json");
    await writeFile(filePath, JSON.stringify({ version: 1 }), "utf8");
    await chmod(filePath, 0o600);

    const writes: string[] = [];
    const spy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: string | Uint8Array): boolean => {
        writes.push(String(chunk));
        return true;
      });
    try {
      await loadConfig();
    } finally {
      spy.mockRestore();
    }
    expect(writes.join("")).not.toContain("permissions are too open");
  });
});

describe("saveConfig", () => {
  it("creates the config file with mode 0600", async () => {
    await saveConfig({ version: 1, token: "my-token-xyz12345" });
    const dir = join(tmpDir, "figma-exporter");
    const filePath = join(dir, "config.json");
    const info = await stat(filePath);
    // Mode should be exactly 0o100600 (regular file + 0600 permissions)
    expect(info.mode & 0o777).toBe(0o600);
  });

  it("creates the config directory with mode 0700", async () => {
    await saveConfig({ version: 1 });
    const dir = join(tmpDir, "figma-exporter");
    const info = await stat(dir);
    expect(info.mode & 0o777).toBe(0o700);
  });

  it("written file can be read back and round-trips", async () => {
    const original = {
      version: 1 as const,
      token: "round-trip-token123",
      teams: [{ id: "t1", name: "Alpha" }],
    };
    await saveConfig(original);
    const loaded = await loadConfig();
    expect(loaded).toEqual(original);
  });

  it("overwrites an existing config preserving structure", async () => {
    await saveConfig({
      version: 1,
      token: "old-token-12345678",
      teams: [{ id: "t1", name: "Team A" }],
    });
    await saveConfig({
      version: 1,
      teams: [{ id: "t1", name: "Team A" }],
    });
    const loaded = await loadConfig();
    expect(loaded.token).toBeUndefined();
    expect(loaded.teams).toEqual([{ id: "t1", name: "Team A" }]);
  });
});
