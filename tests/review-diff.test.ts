import { describe, expect, test } from "bun:test";
import { analyzeNumstat, buildReviewPrompt, isTestFile, matchesRiskPath, parseVerdict } from "../bin/review-diff.ts";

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
  test("flags default, custom, and renamed risk paths case-insensitively", () => {
    expect(matchesRiskPath("src/auth/session.ts")).toBe(true);
    expect(matchesRiskPath("db/002_add_users.sql")).toBe(true);
    expect(matchesRiskPath(".github/workflows/ci.yml")).toBe(true);
    expect(matchesRiskPath("src/ui/Button.tsx")).toBe(false);
    expect(matchesRiskPath("bin/review-diff.ts", ["bin/*"])).toBe(true);
    expect(matchesRiskPath("src/{auth => misc}/login.ts")).toBe(true);
  });
});

describe("analyzeNumstat", () => {
  test("skips small non-risky changes even with larger test files", () => {
    const numstat = [
      "12\t4\tsrc/format.ts",
      "90\t10\ttests/format.test.ts",
    ].join("\n");
    const stats = analyzeNumstat(numstat, [], 60);
    expect(stats.nonTestLines).toBe(16);
    expect(stats.testLines).toBe(100);
    expect(stats.reviewRequired).toBe(false);
    expect(stats.reason).toBe("below-threshold:16<60");
  });

  test("requires review at or above threshold", () => {
    const stats = analyzeNumstat("45\t15\tsrc/engine.ts\n", [], 60);
    expect(stats.reviewRequired).toBe(true);
    expect(stats.reason).toBe("size:60>=60");
  });

  test("requires review on tiny diff touching risky path", () => {
    const stats = analyzeNumstat("1\t1\tsrc/auth/token.ts\n", [], 60);
    expect(stats.reviewRequired).toBe(true);
    expect(stats.reason).toBe("risk-path:src/auth/token.ts");
  });
});

describe("parseVerdict", () => {
  test("extracts final VERDICT line and fails closed on missing verdict", () => {
    expect(parseVerdict("Looks solid.\nVERDICT: PASS\n")).toBe("PASS");
    expect(parseVerdict("1. [CRITICAL] bug\nVERDICT: FAIL")).toBe("FAIL");
    expect(parseVerdict("Some discussion mentioning VERDICT: PASS inline")).toBe("UNKNOWN");
    expect(parseVerdict("No verdict emitted")).toBe("UNKNOWN");
  });
});

describe("buildReviewPrompt", () => {
  test("includes diff, spec, and 4-axis rubric including structural bloat", () => {
    const stats = analyzeNumstat("70\t0\tsrc/app.ts\n", [], 60);
    const prompt = buildReviewPrompt({ base: "origin/main", stats, diff: "+const x = 1;", specText: "Must handle X" });
    expect(prompt).toContain("STRUCTURAL SIMPLICITY & BLOAT");
    expect(prompt).toContain("Must handle X");
    expect(prompt).toContain("+const x = 1;");
  });
});
