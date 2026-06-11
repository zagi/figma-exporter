/**
 * Table-driven tests for parseTeamRef and parseFileRef in src/core/refs.ts.
 *
 * Matrix covers:
 *  - Raw numeric team id (valid lengths, edge cases)
 *  - Team URLs (with/without www, with trailing name + path, with query/hash)
 *  - Raw file keys (valid, too short, too long, all-digits rejected)
 *  - File URLs with /file/, /design/, /board/, /slides/
 *  - Branch URLs (returns the BRANCH key, not the main file key)
 *  - Garbage inputs, empty string, non-Figma URLs
 *  - Whitespace tolerance
 */

import { describe, expect, it } from "vitest";
import {
  describeRefFormats,
  parseFileRef,
  parseTeamRef,
} from "../src/core/refs.js";

// ---------------------------------------------------------------------------
// parseTeamRef
// ---------------------------------------------------------------------------

describe("parseTeamRef", () => {
  // Raw numeric ids
  it.each([
    // [description, input, expected]
    ["5-digit raw id", "12345", "12345"],
    [
      "25-digit raw id",
      "1234567890123456789012345",
      "1234567890123456789012345",
    ],
    ["typical 11-digit id", "12345678901", "12345678901"],
  ])("%s → returns id", (_desc, input, expected) => {
    expect(parseTeamRef(input)).toBe(expected);
  });

  it.each([
    ["4-digit (too short)", "1234"],
    ["26-digit (too long)", "12345678901234567890123456"],
    ["contains letters", "1234a6789"],
  ])("%s → null", (_desc, input) => {
    expect(parseTeamRef(input)).toBeNull();
  });

  // Adversarial URL negatives — must not match despite superficially figma-like structure
  it.each([
    [
      "subdomain attack: figma.com.evil.com",
      "https://figma.com.evil.com/files/team/123456789/x",
    ],
    [
      "wrong host: evil.com with figma path",
      "https://evil.com/files/team/123456789",
    ],
    [
      "credentials attack: figma.com@evil.com (host is evil.com)",
      "https://figma.com@evil.com/files/team/123456789",
    ],
    ["26-digit raw id (one digit too many)", "12345678901234567890123456"],
  ])("adversarial team negative: %s → null", (_desc, input) => {
    expect(parseTeamRef(input)).toBeNull();
  });

  // Team URLs
  it.each([
    [
      "no www, no trailing path",
      "https://figma.com/files/team/123456789",
      "123456789",
    ],
    ["with www", "https://www.figma.com/files/team/123456789", "123456789"],
    [
      "with trailing /Name",
      "https://www.figma.com/files/team/123456789/Design-Systems",
      "123456789",
    ],
    [
      "with query string",
      "https://www.figma.com/files/team/123456789?foo=bar",
      "123456789",
    ],
    [
      "with hash",
      "https://www.figma.com/files/team/123456789#anchor",
      "123456789",
    ],
    [
      "http (not https)",
      "http://www.figma.com/files/team/98765432100",
      "98765432100",
    ],
    [
      "uppercase HTTPS accepted",
      "HTTPS://www.figma.com/files/team/12345678901",
      "12345678901",
    ],
  ])("team URL %s → team id", (_desc, input, expected) => {
    expect(parseTeamRef(input)).toBe(expected);
  });

  it.each([
    [
      "design URL (not a team URL)",
      "https://www.figma.com/design/ABCdef1234567890/Name",
    ],
    ["project URL", "https://www.figma.com/files/project/123456789"],
    ["figma.com/files/recent", "https://www.figma.com/files/recent"],
    ["empty string", ""],
    ["garbage", "not-a-valid-ref"],
    ["spaces only", "   "],
  ])("team URL negative: %s → null", (_desc, input) => {
    expect(parseTeamRef(input)).toBeNull();
  });

  it("trims leading/trailing whitespace from raw id", () => {
    expect(parseTeamRef("  123456789  ")).toBe("123456789");
  });

  it("trims leading/trailing whitespace from URL", () => {
    expect(parseTeamRef("  https://figma.com/files/team/123456789  ")).toBe(
      "123456789",
    );
  });
});

// ---------------------------------------------------------------------------
// parseFileRef
// ---------------------------------------------------------------------------

// A valid 16-char alphanumeric key used in many test cases
const VALID_KEY = "ABCdef1234567890";
// A 15-char valid key (minimum length)
const MIN_KEY = "ABCdef123456789";
// A 128-char valid key (maximum length)
const MAX_KEY = "A".repeat(128);

describe("parseFileRef", () => {
  // Raw file keys
  it.each([
    ["16-char mixed case key", VALID_KEY, VALID_KEY],
    ["15-char minimum key", MIN_KEY, MIN_KEY],
    ["128-char maximum key", MAX_KEY, MAX_KEY],
    ["letters + digits", "aB3dE6fG9hJ2kL5", "aB3dE6fG9hJ2kL5"],
  ])("%s → key", (_desc, input, expected) => {
    expect(parseFileRef(input)).toBe(expected);
  });

  it.each([
    ["14-char key (too short)", "ABCdef12345678"],
    ["129-char key (too long)", "A".repeat(129)],
    [
      "all-digits 16 chars (rejected — looks like team id length)",
      "1234567890123456",
    ],
    ["all-digits 5 chars (team id range)", "12345"],
    [
      "all-digits 26 chars (rejected — any length)",
      "12345678901234567890123456",
    ],
    ["contains hyphen", "ABCdef123-567890"],
    ["empty string", ""],
    ["spaces only", "   "],
  ])("raw key negative: %s → null", (_desc, input) => {
    expect(parseFileRef(input)).toBeNull();
  });

  // URL variants
  it.each([
    [
      "/file/ URL",
      `https://www.figma.com/file/${VALID_KEY}/My-File`,
      VALID_KEY,
    ],
    [
      "/design/ URL",
      `https://www.figma.com/design/${VALID_KEY}/My-Design`,
      VALID_KEY,
    ],
    [
      "/board/ URL",
      `https://www.figma.com/board/${VALID_KEY}/My-Board`,
      VALID_KEY,
    ],
    [
      "/slides/ URL",
      `https://www.figma.com/slides/${VALID_KEY}/My-Slides`,
      VALID_KEY,
    ],
    [
      "no trailing name",
      `https://www.figma.com/design/${VALID_KEY}`,
      VALID_KEY,
    ],
    [
      "with query string (stripped)",
      `https://www.figma.com/design/${VALID_KEY}?node-id=0:1`,
      VALID_KEY,
    ],
    [
      "with hash (stripped)",
      `https://www.figma.com/design/${VALID_KEY}#anchor`,
      VALID_KEY,
    ],
    ["no www", `https://figma.com/design/${VALID_KEY}/File`, VALID_KEY],
    ["http", `http://figma.com/design/${VALID_KEY}/File`, VALID_KEY],
  ])("file URL %s → key", (_desc, input, expected) => {
    expect(parseFileRef(input)).toBe(expected);
  });

  // Branch URLs — branch key returned, NOT the main file key
  const BRANCH_KEY = "BranchKey1234567";

  it.each([
    [
      "/design/ with /branch/",
      `https://www.figma.com/design/${VALID_KEY}/Name/branch/${BRANCH_KEY}/BranchName`,
      BRANCH_KEY,
    ],
    [
      "/file/ with /branch/",
      `https://www.figma.com/file/${VALID_KEY}/Name/branch/${BRANCH_KEY}`,
      BRANCH_KEY,
    ],
    [
      "branch key with query string",
      `https://www.figma.com/design/${VALID_KEY}/Name/branch/${BRANCH_KEY}?node-id=1:2`,
      BRANCH_KEY,
    ],
  ])("branch URL %s → branch key", (_desc, input, expected) => {
    expect(parseFileRef(input)).toBe(expected);
  });

  // Negative — URLs that should not parse as file refs
  it.each([
    ["team URL", `https://www.figma.com/files/team/123456789`],
    ["figma.com/files/recent", "https://www.figma.com/files/recent"],
    ["figma.com root", "https://figma.com"],
    ["non-figma URL", "https://example.com/design/ABCdef1234567890"],
    ["garbage string", "not-a-url"],
    ["empty string", ""],
  ])("file URL negative: %s → null", (_desc, input) => {
    expect(parseFileRef(input)).toBeNull();
  });

  // Adversarial URL negatives — must not match despite superficially figma-like structure
  it.each([
    [
      "subdomain attack: figma.com.evil.com",
      "https://figma.com.evil.com/design/AbCdEf1234567890abcd/x",
    ],
    [
      "wrong host: evil.com with figma path",
      "https://evil.com/design/AbCdEf1234567890abcd/x",
    ],
    [
      "credentials attack: figma.com@evil.com (host is evil.com)",
      "https://figma.com@evil.com/design/AbCdEf1234567890abcd/x",
    ],
    [
      "non-standard port 8080 (regex anchors figma.com/ so port breaks match)",
      "https://www.figma.com:8080/design/AbCdEf1234567890abcd/x",
    ],
    [
      "percent-encoded slash in path segment — key too short after decode",
      "https://www.figma.com/design/Name%2Fbranch%2FEvilKey123456789",
    ],
  ])("adversarial file negative: %s → null", (_desc, input) => {
    expect(parseFileRef(input)).toBeNull();
  });

  // Safe behavior: query string cannot inject a fake branch key
  it("query-string branch path is ignored — only the path-segment key is returned", () => {
    // ?path=/branch/EvilKey1234567890ab in the query must NOT override the real file key
    const result = parseFileRef(
      "https://www.figma.com/design/AbCdEf1234567890abcd/x?path=/branch/EvilKey1234567890ab",
    );
    expect(result).toBe("AbCdEf1234567890abcd");
  });

  it("trims leading/trailing whitespace from raw key", () => {
    expect(parseFileRef(`  ${VALID_KEY}  `)).toBe(VALID_KEY);
  });

  it("trims leading/trailing whitespace from URL", () => {
    expect(
      parseFileRef(`  https://www.figma.com/design/${VALID_KEY}/Name  `),
    ).toBe(VALID_KEY);
  });
});

// ---------------------------------------------------------------------------
// describeRefFormats
// ---------------------------------------------------------------------------

describe("describeRefFormats", () => {
  it("returns a non-empty string", () => {
    const result = describeRefFormats();
    expect(typeof result).toBe("string");
    expect(result.length).toBeGreaterThan(0);
  });

  it("mentions figma.com", () => {
    expect(describeRefFormats()).toMatch(/figma\.com/i);
  });
});
