import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const INSTALL_SH = join(REPO_ROOT, "install.sh");
const RULES_SRC = join(REPO_ROOT, "plugin/rules/coding-standards.md");

function runInstall(home: string, args: string[] = []) {
  const res = Bun.spawnSync(["bash", INSTALL_SH, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: res.exitCode, stdout: res.stdout.toString(), stderr: res.stderr.toString() };
}

describe("install.sh three-harness user-scope setup", () => {
  test("installs symlinks + fenced Codex rule idempotently and uninstalls cleanly", () => {
    const home = mkdtempSync(join(tmpdir(), "cf-install-"));
    try {
      const rulesText = readFileSync(RULES_SRC, "utf8").trimEnd();
      // Scope global coding standards to code + governed CI/deps/rules files
      // (Antigravity `trigger: glob` + Claude Code `paths:`) so non-coding seats stay lean at boot.
      expect(rulesText.startsWith("---\ntrigger: glob\nglobs: ")).toBe(true);
      expect(rulesText).toContain(".github/workflows/**");
      expect(rulesText).toContain(".agents/rules/**");
      expect(rulesText).toContain("\npaths:\n");
      const rulesBody = rulesText.replace(/^---\n[\s\S]*?\n---\n+/, "");
      const first = runInstall(home);
      expect(first.code).toBe(0);

      // Claude Code & Antigravity rule and skill symlinks
      expect(readlinkSync(join(home, ".claude/rules/codeflow-standards.md"))).toBe(RULES_SRC);
      expect(readlinkSync(join(home, ".gemini/config/rules/codeflow-standards.md"))).toBe(RULES_SRC);
      expect(readlinkSync(join(home, ".local/bin/review-diff"))).toBe(join(REPO_ROOT, "bin/review-diff.ts"));
      expect(readlinkSync(join(home, ".agents/skills/review"))).toBe(join(REPO_ROOT, "plugin/skills/review"));
      expect(readlinkSync(join(home, ".gemini/config/skills/review"))).toBe(join(REPO_ROOT, "plugin/skills/review"));

      // Codex fenced managed section (pull-only pointer so non-coding sessions stay lean)
      const codexAgents = join(home, ".codex/AGENTS.md");
      const firstContent = readFileSync(codexAgents, "utf8");
      expect(firstContent).toContain("<!-- codeflow:start -->");
      expect(firstContent).toContain(RULES_SRC);
      expect(firstContent).toContain("/review");
      expect(firstContent).not.toContain(rulesBody);
      expect(firstContent).not.toContain("trigger: glob");
      expect(firstContent).not.toContain("paths:");
      expect(firstContent).toContain("<!-- codeflow:end -->");

      // Idempotent re-run produces identical output
      expect(runInstall(home).code).toBe(0);
      expect(readFileSync(codexAgents, "utf8")).toBe(firstContent);

      // Uninstall removes managed symlinks and removes empty AGENTS.md
      expect(runInstall(home, ["--uninstall"]).code).toBe(0);
      expect(existsSync(join(home, ".claude/rules/codeflow-standards.md"))).toBe(false);
      expect(existsSync(join(home, ".gemini/config/rules/codeflow-standards.md"))).toBe(false);
      expect(existsSync(join(home, ".gemini/config/skills/review"))).toBe(false);
      expect(existsSync(codexAgents)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("preserves existing user content in ~/.codex/AGENTS.md across install, re-install, and uninstall", () => {
    const home = mkdtempSync(join(tmpdir(), "cf-install-user-"));
    try {
      const codexDir = join(home, ".codex");
      const codexAgents = join(codexDir, "AGENTS.md");
      mkdirSync(codexDir, { recursive: true });
      const userHeader = "# My Personal Codex Rules\n\n- Always use tabs.\n";
      writeFileSync(codexAgents, userHeader);

      expect(runInstall(home).code).toBe(0);
      const afterInstall = readFileSync(codexAgents, "utf8");
      expect(afterInstall.startsWith(userHeader)).toBe(true);
      expect(afterInstall).toContain("<!-- codeflow:start -->");

      // Add user footer after fenced block; re-install must keep both header and footer
      const userFooter = "\n## Footer\n- Keep me.\n";
      writeFileSync(codexAgents, afterInstall + userFooter);
      expect(runInstall(home).code).toBe(0);
      const afterReinstall = readFileSync(codexAgents, "utf8");
      expect(afterReinstall.startsWith(userHeader)).toBe(true);
      expect(afterReinstall.endsWith(userFooter)).toBe(true);

      // Uninstall removes only the fenced block
      expect(runInstall(home, ["--uninstall"]).code).toBe(0);
      const afterUninstall = readFileSync(codexAgents, "utf8");
      expect(afterUninstall).not.toContain("<!-- codeflow:start -->");
      expect(afterUninstall).toContain("# My Personal Codex Rules");
      expect(afterUninstall).toContain("- Always use tabs.");
      expect(afterUninstall).toContain("- Keep me.");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("fails closed on malformed fence markers and refuses to clobber non-symlink files or foreign symlinks", () => {
    const home = mkdtempSync(join(tmpdir(), "cf-install-safe-"));
    try {
      // Malformed fence in ~/.codex/AGENTS.md must not be overwritten
      const codexDir = join(home, ".codex");
      const codexAgents = join(codexDir, "AGENTS.md");
      mkdirSync(codexDir, { recursive: true });
      const broken = "# User\n<!-- codeflow:start -->\nunclosed user content\n";
      writeFileSync(codexAgents, broken);
      expect(runInstall(home).code).not.toBe(0);
      expect(readFileSync(codexAgents, "utf8")).toBe(broken);
      expect(runInstall(home, ["--uninstall"]).code).not.toBe(0);
      expect(readFileSync(codexAgents, "utf8")).toBe(broken);

      // Clean AGENTS.md, then test non-symlink guard on Antigravity rule path
      rmSync(codexAgents);
      const agyRules = join(home, ".gemini/config/rules");
      mkdirSync(agyRules, { recursive: true });
      const userRule = join(agyRules, "codeflow-standards.md");
      writeFileSync(userRule, "# Custom user rule\n");
      expect(runInstall(home).code).not.toBe(0);
      expect(readFileSync(userRule, "utf8")).toBe("# Custom user rule\n");

      // Foreign symlink at Antigravity rule path is not deleted by --uninstall
      rmSync(userRule);
      const other = join(home, "other.md");
      writeFileSync(other, "other");
      symlinkSync(other, userRule);
      expect(runInstall(home, ["--uninstall"]).code).toBe(0);
      expect(lstatSync(userRule).isSymbolicLink()).toBe(true);
      expect(readlinkSync(userRule)).toBe(other);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
