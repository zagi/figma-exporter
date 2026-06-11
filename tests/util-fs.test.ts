import { randomBytes } from "node:crypto";
import * as fsp from "node:fs/promises";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  atomicWriteFile,
  atomicWriteJson,
  ensureDir,
  expandTilde,
  PART_SUFFIX_PATTERN,
  sanitizeName,
} from "../src/util/fs.js";

vi.mock("node:fs/promises", { spy: true });

// ---------------------------------------------------------------------------
// sanitizeName
// ---------------------------------------------------------------------------
describe("sanitizeName", () => {
  it("returns Untitled for empty string", () => {
    expect(sanitizeName("")).toBe("Untitled");
  });

  it("returns Untitled for whitespace-only", () => {
    expect(sanitizeName("   ")).toBe("Untitled");
  });

  it("removes control characters", () => {
    expect(sanitizeName("foo\x00\x1Fbar")).toBe("foo bar");
  });

  it("removes DEL (U+007F)", () => {
    expect(sanitizeName("foo\x7Fbar")).toBe("foobar");
  });

  it("replaces path-separator and forbidden chars with underscore", () => {
    expect(sanitizeName('a/b\\c:d*e?f"g<h>i|j')).toBe("a_b_c_d_e_f_g_h_i_j");
  });

  it("collapses multiple whitespace runs to single space", () => {
    expect(sanitizeName("foo   bar\t\tbaz")).toBe("foo bar baz");
  });

  it("trims leading and trailing whitespace", () => {
    expect(sanitizeName("  hello  ")).toBe("hello");
  });

  it("strips trailing dots and spaces", () => {
    expect(sanitizeName("hello...")).toBe("hello");
    expect(sanitizeName("hello   ")).toBe("hello");
    expect(sanitizeName("hello. .")).toBe("hello");
  });

  it("prefixes Windows reserved name CON", () => {
    expect(sanitizeName("CON")).toBe("_CON");
  });

  it("prefixes Windows reserved name con (case-insensitive)", () => {
    expect(sanitizeName("con")).toBe("_con");
  });

  it("prefixes Windows reserved names with extension", () => {
    expect(sanitizeName("NUL.txt")).toBe("_NUL.txt");
  });

  it("prefixes COM1 through COM9", () => {
    for (let i = 1; i <= 9; i++) {
      expect(sanitizeName(`COM${i}`)).toBe(`_COM${i}`);
    }
  });

  it("prefixes LPT1 through LPT9", () => {
    for (let i = 1; i <= 9; i++) {
      expect(sanitizeName(`LPT${i}`)).toBe(`_LPT${i}`);
    }
  });

  it("does NOT prefix COM0 or LPT0 (not reserved)", () => {
    expect(sanitizeName("COM0")).toBe("COM0");
    expect(sanitizeName("LPT0")).toBe("LPT0");
  });

  it("does NOT prefix PRN1 (not reserved)", () => {
    expect(sanitizeName("PRN1")).toBe("PRN1");
  });

  it("truncates to 100 code points", () => {
    const long = "a".repeat(200);
    const result = sanitizeName(long);
    expect([...result].length).toBe(100);
  });

  it("truncates counting code points not bytes for emoji", () => {
    // Each emoji is 1 code point, 4 bytes
    const emojis = "😀".repeat(120);
    const result = sanitizeName(emojis);
    expect([...result].length).toBe(100);
  });

  it("preserves emoji unchanged", () => {
    expect(sanitizeName("Hello 🌍")).toBe("Hello 🌍");
  });

  it("preserves unicode letters", () => {
    expect(sanitizeName("Привет мир")).toBe("Привет мир");
  });

  it("NFC-normalises input", () => {
    // café: 'e' + combining acute accent → NFC é
    const nfd = "café";
    const nfc = "café";
    expect(sanitizeName(nfd)).toBe(nfc);
  });

  it("returns Untitled when result collapses to empty after stripping", () => {
    expect(sanitizeName("...")).toBe("Untitled");
  });

  it("handles PRN reserved name", () => {
    expect(sanitizeName("PRN")).toBe("_PRN");
  });

  it("handles AUX reserved name", () => {
    expect(sanitizeName("AUX")).toBe("_AUX");
  });
});

// ---------------------------------------------------------------------------
// atomicWriteFile
// ---------------------------------------------------------------------------
describe("atomicWriteFile", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "fe-test-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("writes string content correctly", async () => {
    const dest = join(tmpDir, "out.txt");
    await atomicWriteFile(dest, "hello world");
    const content = await readFile(dest, "utf8");
    expect(content).toBe("hello world");
  });

  it("writes binary (Uint8Array) content correctly", async () => {
    const dest = join(tmpDir, "out.bin");
    const data = new Uint8Array([0x00, 0x01, 0x02, 0xff, 0xfe]);
    await atomicWriteFile(dest, data);
    const buf = await readFile(dest);
    expect(buf).toEqual(Buffer.from(data));
  });

  it("leaves no .part-* residue when rename fails (dest is a non-empty dir)", async () => {
    // Create a non-empty directory at the target path so rename fails
    // (can't rename a file over a non-empty directory on POSIX).
    // The tmp file is written to tmpDir first (same directory), then rename
    // to the directory path fails → cleanup should unlink the tmp.
    const destAsDir = join(tmpDir, "blocker");
    await mkdir(destAsDir);
    // Put a file inside so the directory is non-empty (ensures ENOTDIR/EISDIR)
    await writeFile(join(destAsDir, "sentinel"), "x");
    await expect(atomicWriteFile(destAsDir, "data")).rejects.toThrow();
    // No .part-* files should remain in tmpDir
    const entries = await readdir(tmpDir);
    const parts = entries.filter((e) => PART_SUFFIX_PATTERN.test(e));
    expect(parts).toHaveLength(0);
  });

  it("overwrites an existing file atomically", async () => {
    const dest = join(tmpDir, "existing.txt");
    await writeFile(dest, "old content");
    await atomicWriteFile(dest, "new content");
    const content = await readFile(dest, "utf8");
    expect(content).toBe("new content");
  });

  it("creates the file with correct size for binary data", async () => {
    const dest = join(tmpDir, "binary.bin");
    const data = randomBytes(1024);
    await atomicWriteFile(dest, data);
    const info = await stat(dest);
    expect(info.size).toBe(1024);
  });

  it("applies mode option to the written file", async () => {
    const dest = join(tmpDir, "secret.txt");
    await atomicWriteFile(dest, "sensitive", { mode: 0o600 });
    const info = await stat(dest);
    expect(info.mode & 0o777).toBe(0o600);
  });

  it("applies mode 0644 when specified", async () => {
    const dest = join(tmpDir, "readable.txt");
    await atomicWriteFile(dest, "world readable", { mode: 0o644 });
    const info = await stat(dest);
    expect(info.mode & 0o777).toBe(0o644);
  });

  it("works without mode option (existing callers unaffected)", async () => {
    const dest = join(tmpDir, "nomode.txt");
    await atomicWriteFile(dest, "no mode set");
    const content = await readFile(dest, "utf8");
    expect(content).toBe("no mode set");
  });

  it("passes mode to writeFile at creation time when mode is requested", async () => {
    // vi.mock("node:fs/promises", { spy: true }) at the top of this file makes
    // all exports auto-spied. vi.mocked() retrieves the tracked spy so we can
    // inspect call arguments — confirming { mode: 0o600 } is passed at file
    // creation time, not only after chmod.
    const spy = vi.mocked(fsp.writeFile);
    spy.mockClear();
    const dest = join(tmpDir, "spy-mode.txt");
    await atomicWriteFile(dest, "secret data", { mode: 0o600 });
    // Find the call that wrote the .part- temp file
    const modeCall = spy.mock.calls.find(
      (args) =>
        typeof args[0] === "string" &&
        PART_SUFFIX_PATTERN.test(args[0] as string),
    );
    expect(modeCall).toBeDefined();
    // Third argument should be an object containing mode: 0o600
    expect(modeCall?.[2]).toEqual(expect.objectContaining({ mode: 0o600 }));
  });

  it("passes undefined (not a mode object) to writeFile when no mode requested", async () => {
    const spy = vi.mocked(fsp.writeFile);
    spy.mockClear();
    const dest = join(tmpDir, "spy-nomode.txt");
    await atomicWriteFile(dest, "no mode data");
    const modeCall = spy.mock.calls.find(
      (args) =>
        typeof args[0] === "string" &&
        PART_SUFFIX_PATTERN.test(args[0] as string),
    );
    expect(modeCall).toBeDefined();
    // Third argument should be undefined when no mode is requested
    expect(modeCall?.[2]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// atomicWriteJson
// ---------------------------------------------------------------------------
describe("atomicWriteJson", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "fe-json-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("writes pretty-printed JSON", async () => {
    const dest = join(tmpDir, "out.json");
    await atomicWriteJson(dest, { a: 1, b: [2, 3] });
    const raw = await readFile(dest, "utf8");
    expect(raw).toBe(JSON.stringify({ a: 1, b: [2, 3] }, null, 2));
  });

  it("round-trips nested unicode content correctly", async () => {
    const dest = join(tmpDir, "unicode.json");
    const value = {
      name: "Привет мир",
      emoji: "🌍🎉",
      nested: { greeting: "café", symbols: ["α", "β", "γ"] },
    };
    await atomicWriteJson(dest, value);
    const raw = await readFile(dest, "utf8");
    expect(JSON.parse(raw)).toEqual(value);
    // Confirm it is pretty-printed (contains newlines and indentation)
    expect(raw).toContain("\n  ");
  });
});

// ---------------------------------------------------------------------------
// ensureDir
// ---------------------------------------------------------------------------
describe("ensureDir", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "fe-dir-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("creates nested directories", async () => {
    const nested = join(tmpDir, "a", "b", "c");
    await ensureDir(nested);
    const info = await stat(nested);
    expect(info.isDirectory()).toBe(true);
  });

  it("does not throw if directory already exists", async () => {
    await expect(ensureDir(tmpDir)).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// PART_SUFFIX_PATTERN
// ---------------------------------------------------------------------------
describe("PART_SUFFIX_PATTERN", () => {
  it("matches a valid .part-<pid>-<rand> suffix with hex rand", () => {
    // rand is now crypto.randomBytes(4).toString("hex") — always 8 hex chars
    expect(PART_SUFFIX_PATTERN.test("file.txt.part-1234-ab12cdef")).toBe(true);
  });

  it("matches legacy 6-char hex rand for backwards compat", () => {
    expect(PART_SUFFIX_PATTERN.test("file.txt.part-1234-ab12cd")).toBe(true);
  });

  it("does not match a regular file name", () => {
    expect(PART_SUFFIX_PATTERN.test("file.txt")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// expandTilde
// ---------------------------------------------------------------------------

describe("expandTilde", () => {
  it("expands bare ~ to homedir", () => {
    expect(expandTilde("~")).toBe(homedir());
  });

  it("expands ~/foo to homedir()/foo", () => {
    expect(expandTilde("~/foo")).toBe(`${homedir()}/foo`);
  });

  it("expands ~/a/b/c to homedir()/a/b/c", () => {
    expect(expandTilde("~/a/b/c")).toBe(`${homedir()}/a/b/c`);
  });

  it("does NOT expand ~x (tilde not followed by / or end-of-string)", () => {
    expect(expandTilde("~x")).toBe("~x");
  });

  it("does NOT expand /abs/path", () => {
    expect(expandTilde("/abs/path")).toBe("/abs/path");
  });

  it("does NOT expand relative/path", () => {
    expect(expandTilde("relative/path")).toBe("relative/path");
  });

  it("does NOT expand empty string", () => {
    expect(expandTilde("")).toBe("");
  });

  it("does NOT expand a path with ~ in the middle", () => {
    expect(expandTilde("foo/~/bar")).toBe("foo/~/bar");
  });
});
