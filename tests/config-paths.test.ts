import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  configDir,
  configFilePath,
  sessionFilePath,
} from "../src/config/paths.js";

describe("configDir", () => {
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.XDG_CONFIG_HOME;
  });

  afterEach(() => {
    if (saved === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = saved;
    }
  });

  it("uses XDG_CONFIG_HOME when set", () => {
    process.env.XDG_CONFIG_HOME = "/custom/config";
    expect(configDir()).toBe("/custom/config/figma-exporter");
  });

  it("falls back to ~/.config when XDG_CONFIG_HOME is unset", () => {
    delete process.env.XDG_CONFIG_HOME;
    expect(configDir()).toBe(join(homedir(), ".config", "figma-exporter"));
  });

  it("falls back to ~/.config when XDG_CONFIG_HOME is empty string", () => {
    process.env.XDG_CONFIG_HOME = "";
    expect(configDir()).toBe(join(homedir(), ".config", "figma-exporter"));
  });
});

describe("configFilePath", () => {
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.XDG_CONFIG_HOME;
  });

  afterEach(() => {
    if (saved === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = saved;
    }
  });

  it("returns configDir/config.json", () => {
    process.env.XDG_CONFIG_HOME = "/xdg";
    expect(configFilePath()).toBe("/xdg/figma-exporter/config.json");
  });
});

describe("sessionFilePath", () => {
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.XDG_CONFIG_HOME;
  });

  afterEach(() => {
    if (saved === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = saved;
    }
  });

  it("returns configDir/figma-session.json", () => {
    process.env.XDG_CONFIG_HOME = "/xdg";
    expect(sessionFilePath()).toBe("/xdg/figma-exporter/figma-session.json");
  });
});
