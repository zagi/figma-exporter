import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { performLogout } from "../src/commands/logout.js";

let tmpDir: string;
let savedXdg: string | undefined;

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), "fe-logout-"));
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

describe("performLogout", () => {
  it("returns {removedToken: false, removedSession: false} when nothing exists", async () => {
    const result = await performLogout();
    expect(result).toEqual({ removedToken: false, removedSession: false });
  });

  it("removes token from config and reports removedToken: true", async () => {
    // Set up a config with a token
    const { saveConfig } = await import("../src/config/config.js");
    await saveConfig({
      version: 1,
      token: "token-to-remove-123",
      teams: [{ id: "t1", name: "Alpha" }],
    });

    const result = await performLogout();
    expect(result.removedToken).toBe(true);
    expect(result.removedSession).toBe(false);
  });

  it("preserves teams after token removal", async () => {
    const { saveConfig, loadConfig } = await import("../src/config/config.js");
    await saveConfig({
      version: 1,
      token: "preserve-teams-token-123",
      teams: [{ id: "t1", name: "Team Alpha" }],
    });

    await performLogout();

    const config = await loadConfig();
    expect(config.token).toBeUndefined();
    expect(config.teams).toEqual([{ id: "t1", name: "Team Alpha" }]);
  });

  it("removes session file and reports removedSession: true", async () => {
    const dir = join(tmpDir, "figma-exporter");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "figma-session.json"),
      '{"session":"abc"}',
      "utf8",
    );

    const result = await performLogout();
    expect(result.removedSession).toBe(true);
  });

  it("removes both token and session when both exist", async () => {
    const { saveConfig } = await import("../src/config/config.js");
    await saveConfig({ version: 1, token: "both-token-12345678" });

    const dir = join(tmpDir, "figma-exporter");
    await writeFile(join(dir, "figma-session.json"), '{"s":"x"}', "utf8");

    const result = await performLogout();
    expect(result).toEqual({ removedToken: true, removedSession: true });
  });

  it("is idempotent — second call returns all false", async () => {
    const { saveConfig } = await import("../src/config/config.js");
    await saveConfig({ version: 1, token: "idempotent-token-9999" });

    const dir = join(tmpDir, "figma-exporter");
    await writeFile(join(dir, "figma-session.json"), "{}", "utf8");

    await performLogout();
    const second = await performLogout();
    expect(second).toEqual({ removedToken: false, removedSession: false });
  });
});
