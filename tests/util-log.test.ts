import { describe, expect, it } from "vitest";
import { createRedactor, redactor } from "../src/util/log.js";

describe("createRedactor", () => {
  it("replaces a registered secret in plain text", () => {
    const r = createRedactor([]);
    r.add("supersecret123");
    expect(r.redact("token is supersecret123 here")).toBe("token is *** here");
  });

  it("replaces multiple occurrences", () => {
    const r = createRedactor([]);
    r.add("mypassword1");
    expect(r.redact("mypassword1 and mypassword1 again")).toBe(
      "*** and *** again",
    );
  });

  it("replaces secret when embedded inside JSON string", () => {
    const r = createRedactor([]);
    r.add("tok_abc123xyz");
    const json = JSON.stringify({ token: "tok_abc123xyz", other: "value" });
    expect(r.redact(json)).toContain("***");
    expect(r.redact(json)).not.toContain("tok_abc123xyz");
  });

  it("does NOT register secrets shorter than 8 chars", () => {
    const r = createRedactor([]);
    r.add("short");
    expect(r.redact("short is here")).toBe("short is here");
  });

  it("does NOT register a secret of exactly 7 chars", () => {
    const r = createRedactor([]);
    r.add("1234567");
    expect(r.redact("value 1234567 end")).toBe("value 1234567 end");
  });

  it("registers a secret of exactly 8 chars", () => {
    const r = createRedactor([]);
    r.add("12345678");
    expect(r.redact("value 12345678 end")).toBe("value *** end");
  });

  it("strips query strings from HTTP URLs", () => {
    const r = createRedactor([]);
    const url = "https://example.com/path?secret=abc&other=xyz";
    expect(r.redact(url)).toBe("https://example.com/path?[redacted]");
  });

  it("strips query strings from HTTPS S3 signed URLs", () => {
    const r = createRedactor([]);
    const url =
      "https://bucket.s3.amazonaws.com/file.fig?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKID";
    const result = r.redact(url);
    expect(result).toContain("?[redacted]");
    expect(result).not.toContain("X-Amz-Algorithm");
    expect(result).not.toContain("X-Amz-Credential");
  });

  it("handles multiple URLs in the same string", () => {
    const r = createRedactor([]);
    const text =
      "first https://a.com/x?foo=bar then https://b.com/y?baz=qux end";
    const result = r.redact(text);
    expect(result).toBe(
      "first https://a.com/x?[redacted] then https://b.com/y?[redacted] end",
    );
  });

  it("accepts initial secrets via constructor iterable", () => {
    const r = createRedactor(["initialSecret123"]);
    expect(r.redact("contains initialSecret123 here")).toBe(
      "contains *** here",
    );
  });

  it("redacts multiple distinct secrets", () => {
    const r = createRedactor([]);
    r.add("firstSecret1");
    r.add("secondSecret");
    const text = "a firstSecret1 b secondSecret c";
    expect(r.redact(text)).toBe("a *** b *** c");
  });

  it("does not alter text with no secrets or query strings", () => {
    const r = createRedactor([]);
    expect(r.redact("plain clean text")).toBe("plain clean text");
  });

  it("masks longer overlapping secret fully — no fragment leaks", () => {
    // "supertoken1234" contains "token123" as a prefix; if the shorter secret
    // were replaced first the remainder "super****" would leak part of the
    // longer secret.  Sorting longest-first prevents this.
    const r = createRedactor([]);
    r.add("token123"); // 8 chars — qualifies
    r.add("supertoken1234"); // 14 chars — longer, should mask first
    const result = r.redact("auth: supertoken1234");
    expect(result).toBe("auth: ***");
    expect(result).not.toContain("token123");
    expect(result).not.toContain("super");
  });

  it("substring-in-word: secret matched as raw substring (no word boundaries)", () => {
    // Documented behaviour: secrets are matched as raw substrings.
    // "password" appearing inside "mypasswordX" is still redacted.
    const r = createRedactor([]);
    r.add("password"); // exactly 8 chars
    const result = r.redact("value mypasswordXYZ end");
    // The substring "password" inside "mypasswordXYZ" must be redacted.
    expect(result).toBe("value my***XYZ end");
  });

  it("strips query string from URL inside angle brackets, keeping the >", () => {
    const r = createRedactor([]);
    const text = "<https://e.com/p?x=1>";
    const result = r.redact(text);
    expect(result).toBe("<https://e.com/p?[redacted]>");
  });

  it("comma in URL path: query fully redacted, no SECRET substring survives", () => {
    const r = createRedactor([]);
    const url =
      "https://api.example.com/v1/images/abc,def?X-Amz-Signature=SECRETSECRET";
    const result = r.redact(url);
    expect(result).toContain("?[redacted]");
    expect(result).not.toContain("SECRET");
  });

  it("comma inside query: everything after ? redacted including part after comma", () => {
    const r = createRedactor([]);
    const url =
      "https://cdn.example.com/file?ids=1:2,3:4&X-Amz-Signature=SECRETSECRET";
    const result = r.redact(url);
    expect(result).toContain("?[redacted]");
    expect(result).not.toContain("3:4");
    expect(result).not.toContain("SECRET");
  });

  it("angle-bracket context: query redacted and > delimiter preserved (pinning)", () => {
    const r = createRedactor([]);
    const text = "<https://e.com/p?x=1>";
    const result = r.redact(text);
    expect(result).toBe("<https://e.com/p?[redacted]>");
  });
});

describe("redactor singleton", () => {
  it("is exported and has add/redact methods", () => {
    expect(typeof redactor.add).toBe("function");
    expect(typeof redactor.redact).toBe("function");
  });
});
