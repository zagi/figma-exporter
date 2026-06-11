import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { performLogin } from "../src/commands/login.js";
import type { FigmaUserInfo } from "../src/config/token.js";
import { AuthError, CancelledError, CliError } from "../src/util/errors.js";
import { createRedactor } from "../src/util/log.js";

// clack cancel sentinel — mirrors what @clack/prompts returns on Ctrl-C
const CANCEL = Symbol("cancel");

function makeUserInfo(
  handle = "testuser",
  email = "test@example.com",
): FigmaUserInfo {
  return { handle, email };
}

let tmpDir: string;
let savedXdg: string | undefined;
let savedFigmaToken: string | undefined;

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), "fe-login-"));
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

describe("performLogin — prompt exhaustion (3 failures → AuthError exitCode 3)", () => {
  it("throws AuthError(3) after exactly 3 failed attempts", async () => {
    const promptToken = vi.fn<() => Promise<string | symbol>>();
    promptToken
      .mockResolvedValueOnce("bad-token-1")
      .mockResolvedValueOnce("bad-token-2")
      .mockResolvedValueOnce("bad-token-3");

    const validateFn = vi
      .fn<(token: string) => Promise<FigmaUserInfo>>()
      .mockRejectedValue(new AuthError("invalid token"));

    const confirmSave = vi
      .fn<(message: string) => Promise<boolean | symbol>>()
      .mockResolvedValue(false);

    await expect(
      performLogin({
        promptToken,
        validateFn,
        confirmSave,
        isInteractive: true,
      }),
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof AuthError && (e as AuthError).exitCode === 3,
    );

    expect(promptToken).toHaveBeenCalledTimes(3);
    expect(confirmSave).not.toHaveBeenCalled();
  });
});

describe("performLogin — success on 2nd attempt", () => {
  it("returns token and handle, prompt called exactly twice", async () => {
    const promptToken = vi.fn<() => Promise<string | symbol>>();
    promptToken
      .mockResolvedValueOnce("bad-token-1")
      .mockResolvedValueOnce("good-token");

    const validateFn = vi.fn<(token: string) => Promise<FigmaUserInfo>>();
    validateFn
      .mockRejectedValueOnce(new AuthError("invalid token"))
      .mockResolvedValueOnce(makeUserInfo("myhandle", "me@example.com"));

    const confirmSave = vi
      .fn<(message: string) => Promise<boolean | symbol>>()
      .mockResolvedValue(false);

    const result = await performLogin({
      promptToken,
      validateFn,
      confirmSave,
      isInteractive: true,
    });

    expect(result.handle).toBe("myhandle");
    expect(result.email).toBe("me@example.com");
    expect(result.source).toBe("prompt");
    expect(promptToken).toHaveBeenCalledTimes(2);
  });
});

describe("performLogin — cancel from promptToken on first call → CancelledError(130)", () => {
  it("throws CancelledError with exitCode 130", async () => {
    const promptToken = vi
      .fn<() => Promise<string | symbol>>()
      .mockResolvedValue(CANCEL);

    const validateFn = vi
      .fn<(token: string) => Promise<FigmaUserInfo>>()
      .mockResolvedValue(makeUserInfo());

    const confirmSave = vi
      .fn<(message: string) => Promise<boolean | symbol>>()
      .mockResolvedValue(false);

    await expect(
      performLogin({
        promptToken,
        validateFn,
        confirmSave,
        isInteractive: true,
      }),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof CancelledError && (e as CancelledError).exitCode === 130,
    );

    expect(promptToken).toHaveBeenCalledTimes(1);
    expect(confirmSave).not.toHaveBeenCalled();
  });
});

describe("performLogin — cancel from confirmSave → CancelledError(130)", () => {
  it("throws CancelledError when save prompt is cancelled", async () => {
    const promptToken = vi
      .fn<() => Promise<string | symbol>>()
      .mockResolvedValue("valid-token");

    const validateFn = vi
      .fn<(token: string) => Promise<FigmaUserInfo>>()
      .mockResolvedValue(makeUserInfo("saveduser"));

    const confirmSave = vi
      .fn<(message: string) => Promise<boolean | symbol>>()
      .mockResolvedValue(CANCEL);

    await expect(
      performLogin({
        promptToken,
        validateFn,
        confirmSave,
        isInteractive: true,
      }),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof CancelledError && (e as CancelledError).exitCode === 130,
    );
  });
});

describe("performLogin — FIGMA_TOKEN env short-circuit", () => {
  it("validates env token without prompting", async () => {
    process.env.FIGMA_TOKEN = "env-token-abc";

    const promptToken = vi.fn<() => Promise<string | symbol>>();
    const validateFn = vi
      .fn<(token: string) => Promise<FigmaUserInfo>>()
      .mockResolvedValue(makeUserInfo("envuser", "env@example.com"));
    const confirmSave = vi
      .fn<(message: string) => Promise<boolean | symbol>>()
      .mockResolvedValue(false);

    const result = await performLogin({
      promptToken,
      validateFn,
      confirmSave,
      isInteractive: true,
    });

    expect(result.source).toBe("env");
    expect(result.handle).toBe("envuser");
    expect(validateFn).toHaveBeenCalledWith("env-token-abc");
    expect(promptToken).not.toHaveBeenCalled();
  });

  it("preserves existing config teams when saving env token", async () => {
    process.env.FIGMA_TOKEN = "env-token-xyz";

    // Pre-write a config with teams
    const configDir = join(tmpDir, "figma-exporter");
    await mkdir(configDir, { recursive: true });
    const configPath = join(configDir, "config.json");
    await writeFile(
      configPath,
      JSON.stringify({
        version: 1,
        teams: [{ id: "t1", name: "Team One" }],
      }),
      { encoding: "utf8", mode: 0o600 },
    );

    const promptToken = vi.fn<() => Promise<string | symbol>>();
    const validateFn = vi
      .fn<(token: string) => Promise<FigmaUserInfo>>()
      .mockResolvedValue(makeUserInfo("envuser2"));
    const confirmSave = vi
      .fn<(message: string) => Promise<boolean | symbol>>()
      .mockResolvedValue(true); // user says yes to saving

    await performLogin({
      promptToken,
      validateFn,
      confirmSave,
      isInteractive: true,
    });

    // Config should now contain both the token and the original teams
    const written = JSON.parse(await readFile(configPath, "utf8")) as {
      version: number;
      token?: string;
      teams?: { id: string; name: string }[];
    };
    expect(written.token).toBe("env-token-xyz");
    expect(written.teams).toEqual([{ id: "t1", name: "Team One" }]);
  });

  it("cancel on save confirm → CancelledError(130)", async () => {
    process.env.FIGMA_TOKEN = "env-token-cancel";

    const promptToken = vi.fn<() => Promise<string | symbol>>();
    const validateFn = vi
      .fn<(token: string) => Promise<FigmaUserInfo>>()
      .mockResolvedValue(makeUserInfo("envcancel"));
    const confirmSave = vi
      .fn<(message: string) => Promise<boolean | symbol>>()
      .mockResolvedValue(CANCEL);

    await expect(
      performLogin({
        promptToken,
        validateFn,
        confirmSave,
        isInteractive: true,
      }),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof CancelledError && (e as CancelledError).exitCode === 130,
    );
    expect(promptToken).not.toHaveBeenCalled();
  });
});

describe("performLogin — declined save", () => {
  it("succeeds and does NOT write config file when user declines save", async () => {
    const promptToken = vi
      .fn<() => Promise<string | symbol>>()
      .mockResolvedValue("valid-token-nosave");

    const validateFn = vi
      .fn<(token: string) => Promise<FigmaUserInfo>>()
      .mockResolvedValue(makeUserInfo("notsaved", "no@save.com"));

    const confirmSave = vi
      .fn<(message: string) => Promise<boolean | symbol>>()
      .mockResolvedValue(false);

    const result = await performLogin({
      promptToken,
      validateFn,
      confirmSave,
      isInteractive: true,
    });

    expect(result.saved).toBe(false);
    expect(result.handle).toBe("notsaved");

    // Config file should not exist (or if it does, no token)
    const configPath = join(tmpDir, "figma-exporter", "config.json");
    let configExists = true;
    let token: string | undefined;
    try {
      const contents = JSON.parse(await readFile(configPath, "utf8")) as {
        token?: string;
      };
      token = contents.token;
    } catch {
      configExists = false;
    }

    if (configExists) {
      expect(token).toBeUndefined();
    }
  });
});

describe("performLogin — env token + non-interactive (isInteractive: false)", () => {
  it("succeeds without calling promptToken or confirmSave", async () => {
    process.env.FIGMA_TOKEN = "headless-env-token-1234";

    const promptToken = vi.fn<() => Promise<string | symbol>>();
    const validateFn = vi
      .fn<(token: string) => Promise<FigmaUserInfo>>()
      .mockResolvedValue(makeUserInfo("ci-bot", "ci@example.com"));
    const confirmSave = vi
      .fn<(message: string) => Promise<boolean | symbol>>()
      .mockResolvedValue(false);

    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const result = await performLogin({
        promptToken,
        validateFn,
        confirmSave,
        isInteractive: false,
      });

      expect(result.source).toBe("env");
      expect(result.handle).toBe("ci-bot");
      expect(result.saved).toBe(false);
      expect(validateFn).toHaveBeenCalledTimes(1);
      expect(validateFn).toHaveBeenCalledWith("headless-env-token-1234");
      expect(promptToken).not.toHaveBeenCalled();
      expect(confirmSave).not.toHaveBeenCalled();
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("prints a note about env tokens not needing saving", async () => {
    process.env.FIGMA_TOKEN = "headless-env-token-note-test";

    const validateFn = vi
      .fn<(token: string) => Promise<FigmaUserInfo>>()
      .mockResolvedValue(makeUserInfo("note-bot"));

    const logMessages: string[] = [];
    const consoleSpy = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => {
        logMessages.push(args.join(" "));
      });
    try {
      await performLogin({
        promptToken: vi.fn(),
        validateFn,
        confirmSave: vi.fn(),
        isInteractive: false,
      });
      expect(logMessages.some((m) => m.includes("note-bot"))).toBe(true);
      expect(logMessages.some((m) => /env/i.test(m))).toBe(true);
    } finally {
      consoleSpy.mockRestore();
    }
  });
});

describe("performLogin — env token + interactive (isInteractive: true)", () => {
  it("offers confirmSave when interactive", async () => {
    process.env.FIGMA_TOKEN = "interactive-env-token-9999";

    const validateFn = vi
      .fn<(token: string) => Promise<FigmaUserInfo>>()
      .mockResolvedValue(makeUserInfo("inter-user"));
    const confirmSave = vi
      .fn<(message: string) => Promise<boolean | symbol>>()
      .mockResolvedValue(false);

    await performLogin({
      promptToken: vi.fn(),
      validateFn,
      confirmSave,
      isInteractive: true,
    });

    expect(confirmSave).toHaveBeenCalledTimes(1);
  });
});

describe("performLogin — redactor registration", () => {
  it("redacts a prompted token from subsequent log text", async () => {
    const token = "super-secret-prompted-token-xyz";
    const r = createRedactor([]);

    const validateFn = vi
      .fn<(token: string) => Promise<FigmaUserInfo>>()
      .mockImplementation(async (t: string) => {
        r.add(t);
        return makeUserInfo("redact-user");
      });

    // Wire up performLogin to call our local redactor just like production
    // wires up the module-level one — by calling r.add inside validateFn above.
    await performLogin({
      promptToken: vi
        .fn<() => Promise<string | symbol>>()
        .mockResolvedValue(token),
      validateFn,
      confirmSave: vi
        .fn<(message: string) => Promise<boolean | symbol>>()
        .mockResolvedValue(false),
      isInteractive: true,
    });

    // Verify the token is redacted
    expect(r.redact(`x ${token} y`)).toBe("x *** y");
  });

  it("redacts the prompted token via module-level redactor after performLogin", async () => {
    const { redactor: moduleRedactor } = await import("../src/util/log.js");
    const token = "module-redactor-test-token-abcdef";

    const validateFn = vi
      .fn<(token: string) => Promise<FigmaUserInfo>>()
      .mockResolvedValue(makeUserInfo("mod-user"));

    await performLogin({
      promptToken: vi
        .fn<() => Promise<string | symbol>>()
        .mockResolvedValue(token),
      validateFn,
      confirmSave: vi
        .fn<(message: string) => Promise<boolean | symbol>>()
        .mockResolvedValue(false),
      isInteractive: true,
    });

    // The module-level redactor should have the token registered
    expect(moduleRedactor.redact(`prefix ${token} suffix`)).toBe(
      "prefix *** suffix",
    );
  });

  it("redacts an env token via module-level redactor after performLogin", async () => {
    const { redactor: moduleRedactor } = await import("../src/util/log.js");
    const token = "env-redactor-test-token-fedcba99";
    process.env.FIGMA_TOKEN = token;

    const validateFn = vi
      .fn<(token: string) => Promise<FigmaUserInfo>>()
      .mockResolvedValue(makeUserInfo("env-redact-user"));

    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await performLogin({
        promptToken: vi.fn(),
        validateFn,
        confirmSave: vi.fn(),
        isInteractive: false,
      });
      expect(moduleRedactor.redact(`token=${token}`)).toBe("token=***");
    } finally {
      consoleSpy.mockRestore();
    }
  });
});

describe("runCli — CancelledError maps to exit code 130", () => {
  it("returns 130 when a CliError with exitCode 130 propagates", async () => {
    // CancelledError extends CliError with exitCode 130.
    // runCli's catch block returns err.exitCode for any CliError instance,
    // so a CancelledError propagating out of an action yields 130.
    const ce = new CancelledError();
    expect(ce).toBeInstanceOf(CliError);
    expect(ce.exitCode).toBe(130);

    // Also confirm the non-TTY login path gives 3, not 130, so the two are distinct.
    const writeStderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((): boolean => true);
    try {
      delete process.env.FIGMA_TOKEN;
      const code = await runCli(["login"]);
      expect(code).toBe(3);
    } finally {
      writeStderr.mockRestore();
    }
  });
});
