import { describe, expect, test } from "bun:test";
import { analyzeNumstatZ, buildReviewPrompt, isTestFile, matchesRiskPath, parsePositiveNumber, parseVerdict, resolveReviewer } from "../bin/review-diff.ts";

describe("isTestFile", () => {
  test("recognizes standard test paths", () => {
    expect(isTestFile("tests/foo.test.ts")).toBe(true);
    expect(isTestFile("src/bar.spec.tsx")).toBe(true);
    expect(isTestFile("pkg/foo_test.go")).toBe(true);
    expect(isTestFile("test_auth.py")).toBe(true);
    expect(isTestFile("src/auth/login.ts")).toBe(false);
  });
});

describe("matchesRiskPath", () => {
  test("flags default, custom, and non-ASCII risk paths", () => {
    expect(matchesRiskPath("src/auth/session.ts")).toBe(true);
    expect(matchesRiskPath("auth/é.ts")).toBe(true);
    expect(matchesRiskPath("db/002_add_users.sql")).toBe(true);
    expect(matchesRiskPath(".github/workflows/ci.yml")).toBe(true);
    expect(matchesRiskPath("src/ui/Button.tsx")).toBe(false);
    expect(matchesRiskPath("bin/review-diff.ts", ["bin/*"])).toBe(true);
  });
});

describe("analyzeNumstatZ", () => {
  test("skips small non-risky changes even with larger test files", () => {
    const numstat = "12\t4\tsrc/format.ts\x0090\t10\ttests/format.test.ts\x00";
    const stats = analyzeNumstatZ(numstat, [], 60);
    expect(stats.nonTestLines).toBe(16);
    expect(stats.testLines).toBe(100);
    expect(stats.reviewRequired).toBe(false);
    expect(stats.reason).toBe("below-threshold:16<60");
  });

  test("requires review at or above threshold", () => {
    const stats = analyzeNumstatZ("45\t15\tsrc/engine.ts\0", [], 60);
    expect(stats.reviewRequired).toBe(true);
    expect(stats.reason).toBe("size:60>=60");
  });

  test("handles NUL-delimited renames and non-ASCII risk paths", () => {
    const renamed = "1\t1\t\0src/auth/login.ts\0src/misc/login.ts\0";
    expect(analyzeNumstatZ(renamed, [], 60).reviewRequired).toBe(true);
    expect(analyzeNumstatZ("1\t0\tauth/é.ts\0", [], 60).reviewRequired).toBe(true);
  });
});

describe("parseVerdict", () => {
  test("requires final non-empty line and rejects PASS with CRITICAL findings", () => {
    expect(parseVerdict("Looks solid.\nVERDICT: PASS\n")).toBe("PASS");
    expect(parseVerdict("1. [CRITICAL] bug\nVERDICT: FAIL")).toBe("FAIL");
    expect(parseVerdict("VERDICT: PASS\n1. [CRITICAL] late finding")).toBe("UNKNOWN");
    expect(parseVerdict("1. [CRITICAL] real bug\nVERDICT: PASS")).toBe("UNKNOWN");
    expect(parseVerdict("No verdict emitted")).toBe("UNKNOWN");
  });
});

describe("resolveReviewer", () => {
  test("enforces opposite-family selection, Antigravity detection, precedence, and fails closed when ambiguous", () => {
    expect(resolveReviewer("codex", {})).toBe("codex");
    expect(resolveReviewer("claude", {})).toBe("claude");
    expect(resolveReviewer(undefined, { CLAUDECODE: "1" })).toBe("codex");
    expect(resolveReviewer(undefined, { CODEX_THREAD_ID: "abc" })).toBe("claude");
    expect(resolveReviewer(undefined, { CODEFLOW_BUILDER: "codex" })).toBe("claude");
    expect(resolveReviewer(undefined, { CODEFLOW_BUILDER: "antigravity" })).toBe("codex");
    expect(resolveReviewer(undefined, { ANTIGRAVITY_AGENT: "1" })).toBe("codex");
    expect(resolveReviewer(undefined, { ANTIGRAVITY_CONVERSATION_ID: "conv-123" })).toBe("codex");
    // Precedence: explicit > CODEFLOW_BUILDER > CLAUDECODE > CODEX_* > ANTIGRAVITY_*
    expect(resolveReviewer("claude", { ANTIGRAVITY_AGENT: "1" })).toBe("claude");
    expect(resolveReviewer(undefined, { CODEFLOW_BUILDER: "codex", ANTIGRAVITY_AGENT: "1" })).toBe("claude");
    expect(resolveReviewer(undefined, { CODEX_THREAD_ID: "abc", ANTIGRAVITY_AGENT: "1" })).toBe("claude");
    expect(resolveReviewer(undefined, { CLAUDECODE: "1", CODEX_THREAD_ID: "abc", ANTIGRAVITY_AGENT: "1" })).toBe("codex");
    expect(() => resolveReviewer(undefined, {})).toThrow();
    expect(() => resolveReviewer("invalid", {})).toThrow();
  });
});

describe("parsePositiveNumber", () => {
  test("rejects NaN, negative, and invalid numeric flags", () => {
    expect(parsePositiveNumber("60", "--threshold", true)).toBe(60);
    expect(parsePositiveNumber("0", "--threshold", true)).toBe(0);
    expect(() => parsePositiveNumber("nope", "--threshold", true)).toThrow();
    expect(() => parsePositiveNumber("-5", "--threshold", true)).toThrow();
    expect(() => parsePositiveNumber("0", "--max-kb")).toThrow();
  });
});

describe("buildReviewPrompt", () => {
  test("includes diff, spec, and 4-axis rubric including structural bloat", () => {
    const stats = analyzeNumstatZ("70\t0\tsrc/app.ts\0", [], 60);
    const prompt = buildReviewPrompt({ base: "origin/main", stats, diff: "+const x = 1;", specText: "Must handle X" });
    expect(prompt).toContain("STRUCTURAL SIMPLICITY & BLOAT");
    expect(prompt).toContain("Must handle X");
    expect(prompt).toContain("+const x = 1;");
  });
});
