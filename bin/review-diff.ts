#!/usr/bin/env bun
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const DEFAULT_RISK_PATHS = [
  "auth/*", "*/auth/*", "*auth.*", "*oauth*", "*migration*", "*.sql",
  ".github/*", "*dockerfile*", "*docker-compose*", "infra/*", "deploy/*",
  ".env*", "*/.env*", "*secret*", "*credential*", "*.pem", "*.key",
  "package.json", "*/package.json", "pyproject.toml", "Cargo.toml", "go.mod",
];
const EXCLUDED_DIFF_GLOBS = [
  ":!*package-lock.json", ":!*bun.lock*", ":!*pnpm-lock.yaml", ":!*yarn.lock",
  ":!*uv.lock", ":!*Cargo.lock", ":!*.min.js", ":!*.min.css", ":!*.map",
];
const TEST_PATH_RE = /(^|\/)(test|tests|__tests__|spec|specs|__fixtures__|golden)\/|\.(test|spec)\.[^/]+$|_test\.[^/]+$|(^|\/)test_[^/]+$/i;
const UI_PATH_RE = /\.(tsx|jsx|vue|svelte|css|scss|html)$/i;

export const isTestFile = (p: string) => TEST_PATH_RE.test(p);

export function globMatch(path: string, pattern: string): boolean {
  const re = "^" + pattern.toLowerCase().replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$";
  return new RegExp(re).test(path.toLowerCase());
}

export function matchesRiskPath(paths: string | string[], extraPatterns: string[] = []): boolean {
  const list = Array.isArray(paths) ? paths : [paths];
  const patterns = [...DEFAULT_RISK_PATHS, ...extraPatterns];
  return list.some((p) => patterns.some((pat) => globMatch(p, pat)));
}

export interface DiffStats {
  nonTestLines: number; testLines: number; changedFiles: string[];
  riskyFiles: string[]; hasUiFiles: boolean; reviewRequired: boolean; reason: string;
}

/** Parses `git diff --numstat -z -M` (NUL-delimited; handles renames & non-ASCII paths safely). */
export function analyzeNumstatZ(numstatZ: string, extraRiskPaths: string[] = [], threshold = 60): DiffStats {
  let nonTestLines = 0, testLines = 0;
  const changedFiles: string[] = [], riskyFiles: string[] = [];
  const tokens = numstatZ.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const rec = tokens[i];
    if (!rec) continue;
    const [addRaw, delRaw, pathPart] = rec.split("\t");
    if (delRaw === undefined) continue;
    const delta = (Number.parseInt(addRaw, 10) || 0) + (Number.parseInt(delRaw, 10) || 0);
    const paths = pathPart === "" ? [tokens[++i] ?? "", tokens[++i] ?? ""].filter(Boolean) : [pathPart];
    if (paths.length === 0) continue;
    const display = paths.length > 1 ? `${paths[0]} => ${paths[1]}` : paths[0];
    changedFiles.push(display);
    if (paths.every(isTestFile)) testLines += delta;
    else nonTestLines += delta;
    if (matchesRiskPath(paths, extraRiskPaths)) riskyFiles.push(display);
  }
  const hasUiFiles = changedFiles.some((f) => !isTestFile(f) && UI_PATH_RE.test(f));
  if (changedFiles.length === 0) return { nonTestLines, testLines, changedFiles, riskyFiles, hasUiFiles, reviewRequired: false, reason: "empty-diff" };
  if (riskyFiles.length > 0) return { nonTestLines, testLines, changedFiles, riskyFiles, hasUiFiles, reviewRequired: true, reason: `risk-path:${riskyFiles[0]}` };
  if (nonTestLines >= threshold) return { nonTestLines, testLines, changedFiles, riskyFiles, hasUiFiles, reviewRequired: true, reason: `size:${nonTestLines}>=${threshold}` };
  return { nonTestLines, testLines, changedFiles, riskyFiles, hasUiFiles, reviewRequired: false, reason: `below-threshold:${nonTestLines}<${threshold}` };
}

export function parseVerdict(text: string): "PASS" | "FAIL" | "UNKNOWN" {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return "UNKNOWN";
  const m = lines[lines.length - 1].match(/^VERDICT:\s*(PASS|FAIL)$/i);
  if (!m) return "UNKNOWN";
  const verdict = m[1].toUpperCase() as "PASS" | "FAIL";
  const hasCritical = lines.slice(0, -1).some((l) => /^(?:[-*]|\d+\.)?\s*\*{0,2}\[CRITICAL\]\*{0,2}/i.test(l));
  if (verdict === "PASS" && hasCritical) return "UNKNOWN";
  return verdict;
}

export function resolveReviewer(explicit?: string, env: Record<string, string | undefined> = process.env): "codex" | "claude" {
  if (explicit) {
    if (explicit === "codex" || explicit === "claude") return explicit;
    throw new Error(`Invalid --reviewer '${explicit}' (expected 'codex' or 'claude').`);
  }
  const builder = env.CODEFLOW_BUILDER?.toLowerCase();
  if (builder === "claude" || builder === "antigravity") return "codex";
  if (builder === "codex") return "claude";
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return "codex";
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX || env.CODEX_CI) return "claude";
  if (env.ANTIGRAVITY_AGENT || env.ANTIGRAVITY_CONVERSATION_ID) return "codex";
  throw new Error("Cannot infer opposite reviewer model. Pass --reviewer codex|claude or set CODEFLOW_BUILDER=claude|codex|antigravity.");
}

export function parsePositiveNumber(raw: unknown, name: string, allowZero = false): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || (allowZero ? n < 0 : n <= 0)) {
    throw new Error(`Invalid ${name}: '${String(raw)}' (must be a finite number ${allowZero ? ">= 0" : "> 0"}).`);
  }
  return n;
}

export function buildReviewPrompt(opts: { base: string; stats: DiffStats; diff: string; specText?: string; designDocText?: string }): string {
  const out = [
    `You are an independent, read-only code reviewer seeing this change in a fresh context.`,
    `Do NOT edit files, do NOT run full test suites, and skip style/formatting nitpicks.`,
    ``,
    `Audit strictly on 4 axes:`,
    `1. CORRECTNESS & EDGE CASES: logic bugs, race conditions, silent failures, broken contracts.`,
    `2. SECURITY & INVARIANTS: auth/access gaps, injection, secret leaks, boundary violations.`,
    `3. SPEC / BEHAVIOR GAPS: missing requirements or regressions against acceptance criteria.`,
    `4. STRUCTURAL SIMPLICITY & BLOAT: monolith growth, needless abstractions, disproportionate test/fixture bloat.`,
    ``,
    `Report at most 10 numbered findings tagged [CRITICAL] or [WARNING] with file:line and concrete fix.`,
    `End with a final line containing ONLY: VERDICT: PASS (zero CRITICALs) or VERDICT: FAIL (>=1 CRITICAL).`,
    ``,
    `## Diff Summary`,
    `Base: ${opts.base} | Non-test LOC: ${opts.stats.nonTestLines} | Test LOC: ${opts.stats.testLines} | Files: ${opts.stats.changedFiles.length}`,
  ];
  if (opts.stats.riskyFiles.length) out.push(`Risk paths touched: ${opts.stats.riskyFiles.join(", ")}`);
  if (opts.specText) out.push("", "## Specification / Acceptance Criteria", opts.specText.slice(0, 16_000));
  if (opts.designDocText) out.push("", "## Design Language", opts.designDocText.slice(0, 12_000));
  out.push("", "## Git Diff", "```diff", opts.diff, "```");
  return out.join("\n");
}

function runSync(cmd: string[], cwd: string) {
  const p = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
}

function resolveBase(repoRoot: string, explicit?: string): string {
  if (explicit) return explicit;
  for (const ref of ["origin/main", "main", "origin/master", "master", "HEAD~1"]) {
    if (runSync(["git", "rev-parse", "--verify", "--quiet", ref], repoRoot).code === 0) return ref;
  }
  throw new Error("Could not resolve base branch; pass --base <ref>.");
}

function loadRepoConfig(repoRoot: string): { threshold?: number; riskPaths?: string[] } {
  const cfgPath = join(repoRoot, ".codeflow.json");
  if (!existsSync(cfgPath)) return {};
  const c = JSON.parse(readFileSync(cfgPath, "utf8"));
  return {
    threshold: c.review_threshold_loc !== undefined ? parsePositiveNumber(c.review_threshold_loc, "review_threshold_loc", true) : undefined,
    riskPaths: Array.isArray(c.risk_paths) ? c.risk_paths.map(String) : undefined,
  };
}

function parseArgs(argv: string[]) {
  const out: Record<string, string | boolean> = {};
  const flags = new Set(["--help", "-h", "--force", "--check-only", "--dry-run", "--json", "--uncommitted"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") out.help = true;
    else if (flags.has(a)) out[a.slice(2)] = true;
    else if (a.startsWith("--") && i + 1 < argv.length) out[a.slice(2)] = argv[++i];
  }
  return out;
}

async function runReviewer(opts: { reviewer: "codex" | "claude"; model: string; effort: string; repoRoot: string; prompt: string; timeoutSec: number }) {
  const outFile = join(tmpdir(), `codeflow-review-${Date.now()}-${process.pid}.md`);
  const cmd = opts.reviewer === "codex"
    ? ["codex", "exec", "-s", "read-only", "--ephemeral", "--ignore-user-config", "-C", opts.repoRoot, "-c", `model="${opts.model}"`, "-c", `model_reasoning_effort="${opts.effort}"`, "-o", outFile, "-"]
    : ["claude", "-p", "--model", opts.model, "--effort", opts.effort, "--permission-mode", "plan"];
  const proc = Bun.spawn(cmd, { cwd: opts.repoRoot, stdin: new TextEncoder().encode(opts.prompt), stdout: "pipe", stderr: "pipe" });

  let timedOut = false;
  const timeoutPromise = new Promise<{ code: number; output: string; stderr: string }>((resolveTimeout) => {
    const t = setTimeout(() => {
      timedOut = true;
      try { proc.kill("SIGTERM"); } catch {}
      const k = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch {}
        resolveTimeout({ code: 124, output: "", stderr: `Timed out after ${opts.timeoutSec}s` });
      }, 5000);
      proc.exited.then(() => { clearTimeout(k); resolveTimeout({ code: 124, output: "", stderr: `Timed out after ${opts.timeoutSec}s` }); });
    }, opts.timeoutSec * 1000);
    proc.exited.then(() => clearTimeout(t));
  });

  const runPromise = Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    .then(([code, stdout, stderr]) => ({ code, output: stdout.trim(), stderr: stderr.trim() }));

  const res = await Promise.race([runPromise, timeoutPromise]);
  if (!timedOut && opts.reviewer === "codex" && existsSync(outFile)) {
    const fileText = readFileSync(outFile, "utf8").trim();
    try { unlinkSync(outFile); } catch {}
    if (fileText) res.output = fileText;
  } else if (existsSync(outFile)) {
    try { unlinkSync(outFile); } catch {}
  }
  return res;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: review-diff [--base <ref> | --uncommitted] [--spec <file>] [--reviewer codex|claude] [--model <id>] [--effort <lvl>] [--threshold <n>] [--max-kb <n>] [--force] [--check-only] [--dry-run] [--json] [--cwd <dir>]");
    process.exit(0);
  }
  const cwd = resolve(String(args.cwd || process.cwd()));
  const rootRes = runSync(["git", "rev-parse", "--show-toplevel"], cwd);
  if (rootRes.code !== 0) { console.error(`ERROR: Not inside a git repository: ${cwd}`); process.exit(2); }
  const repoRoot = rootRes.stdout.trim();
  const cfg = loadRepoConfig(repoRoot);
  const threshold = args.threshold !== undefined ? parsePositiveNumber(args.threshold, "--threshold", true) : (cfg.threshold ?? 60);
  const maxKb = args["max-kb"] !== undefined ? parsePositiveNumber(args["max-kb"], "--max-kb") : 200;
  const timeoutSec = parsePositiveNumber(process.env.CODEFLOW_REVIEW_TIMEOUT_SEC ?? 900, "CODEFLOW_REVIEW_TIMEOUT_SEC");
  const base = args.uncommitted ? "HEAD" : resolveBase(repoRoot, args.base ? String(args.base) : undefined);
  const diffRange = args.uncommitted ? ["HEAD"] : [`${base}...HEAD`];
  if (args.uncommitted) {
    const untracked = runSync(["git", "ls-files", "--others", "--exclude-standard"], repoRoot).stdout.trim();
    if (untracked) console.error(`NOTE: Untracked files excluded from --uncommitted diff: ${untracked.split("\n").slice(0, 5).join(", ")}`);
  }

  const numstatRes = runSync(["git", "diff", "--numstat", "-z", "-M", ...diffRange, "--", ".", ...EXCLUDED_DIFF_GLOBS], repoRoot);
  if (numstatRes.code !== 0) { console.error(numstatRes.stderr || "git diff --numstat failed"); process.exit(2); }
  const stats = analyzeNumstatZ(numstatRes.stdout, cfg.riskPaths ?? [], threshold);

  if (args["check-only"] || (!stats.reviewRequired && !args.force)) {
    const payload = { status: stats.reviewRequired ? "REQUIRED" : "SKIPPED", base, ...stats };
    console.log(args.json ? JSON.stringify(payload, null, 2) : `REVIEW_${payload.status}: ${stats.reason} (non-test=${stats.nonTestLines}, test=${stats.testLines})`);
    process.exit(0);
  }

  const diffRes = runSync(["git", "diff", "-M", ...diffRange, "--", ".", ...EXCLUDED_DIFF_GLOBS], repoRoot);
  if (diffRes.code !== 0) { console.error(diffRes.stderr || "git diff failed"); process.exit(2); }
  const specText = args.spec ? readFileSync(resolve(cwd, String(args.spec)), "utf8") : undefined;
  const designPath = join(repoRoot, "DESIGN-LANGUAGE.md");
  const designDocText = stats.hasUiFiles && existsSync(designPath) ? readFileSync(designPath, "utf8") : undefined;
  const prompt = buildReviewPrompt({ base, stats, diff: diffRes.stdout, specText, designDocText });

  if (Buffer.byteLength(prompt, "utf8") > maxKb * 1024) {
    console.error(`ERROR: Review prompt (${Math.round(Buffer.byteLength(prompt) / 1024)} KB) exceeds --max-kb ${maxKb}.`);
    process.exit(2);
  }
  if (args["dry-run"]) { console.log(prompt); process.exit(0); }

  const reviewer = resolveReviewer(args.reviewer ? String(args.reviewer) : undefined);
  const model = String(args.model || process.env.CODEFLOW_REVIEW_MODEL || (reviewer === "codex" ? "gpt-6.3-astra" : "opus"));
  const effort = String(args.effort || process.env.CODEFLOW_REVIEW_EFFORT || "high");
  const res = await runReviewer({ reviewer, model, effort, repoRoot, prompt, timeoutSec });
  if (res.code !== 0 || !res.output) { console.error(`ERROR: ${reviewer} exited ${res.code}: ${res.stderr.slice(0, 400)}`); process.exit(2); }

  const verdict = parseVerdict(res.output);
  console.log(args.json ? JSON.stringify({ status: verdict, reviewer, model, effort, base, stats, review: res.output }, null, 2) : res.output);
  process.exit(verdict === "PASS" ? 0 : verdict === "FAIL" ? 1 : 2);
}

if (import.meta.main) {
  main().catch((err) => { console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`); process.exit(2); });
}
