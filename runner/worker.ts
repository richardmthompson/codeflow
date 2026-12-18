#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { flattenTree, SqliteTaskStore, type Task, type TaskStore } from "./store.ts";

export interface WorkerConfig {
  reposDir: string; worktreesDir: string; logsDir: string; reviewDiffPath: string;
  builder: "claude" | "codex"; model: string; effort: string;
  pollMs: number; reconcileMs: number; taskTimeoutMs: number; maxConcurrent: number; reviewMaxKb: number;
  telegramToken?: string; telegramChatId?: string;
}

export function loadWorkerConfig(env: Record<string, string | undefined> = process.env): WorkerConfig {
  const home = homedir(), builder = env.CODEFLOW_BUILDER === "codex" ? "codex" : "claude";
  return {
    reposDir: env.CODEFLOW_REPOS_DIR || join(home, "repos"), worktreesDir: env.CODEFLOW_WORKTREES_DIR || join(home, "worktrees"),
    logsDir: env.CODEFLOW_LOGS_DIR || join(home, ".codeflow", "logs"),
    reviewDiffPath: env.CODEFLOW_REVIEW_DIFF || join(import.meta.dir, "../bin/review-diff.ts"),
    builder, model: env.CODEFLOW_MODEL || (builder === "claude" ? "sonnet" : "gpt-6.3-astra"), effort: env.CODEFLOW_EFFORT || "high",
    pollMs: Number(env.CODEFLOW_POLL_MS) || 5000, reconcileMs: Number(env.CODEFLOW_RECONCILE_MS) || 60_000,
    taskTimeoutMs: Number(env.CODEFLOW_TASK_TIMEOUT_MS) || 3_600_000, maxConcurrent: Math.max(1, Number(env.CODEFLOW_MAX_CONCURRENT) || 2),
    reviewMaxKb: Number(env.CODEFLOW_REVIEW_MAX_KB) || 400,
    telegramToken: env.CODEFLOW_TELEGRAM_TOKEN, telegramChatId: env.CODEFLOW_TELEGRAM_CHAT_ID,
  };
}

const SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
export function sanitizeRepoDirName(repo: string): string {
  if (SLUG_RE.test(repo)) return repo.replace("/", "__");
  if (repo.startsWith("/") && existsSync(repo)) {
    return `${basename(repo).replace(/[^A-Za-z0-9._-]/g, "_")}_${createHash("sha256").update(repo).digest("hex").slice(0, 8)}`;
  }
  throw new Error(`Invalid repo identifier: '${repo}' (expected 'owner/name')`);
}
export function resolveRepoUrl(repo: string): string {
  if (SLUG_RE.test(repo)) return `https://github.com/${repo}.git`;
  if (repo.startsWith("/") && existsSync(repo)) return repo;
  throw new Error(`Invalid repo identifier: '${repo}'`);
}

export function detectTestCmd(worktree: string): string | null {
  const cfgPath = join(worktree, ".codeflow.json");
  if (existsSync(cfgPath)) { try { const c = JSON.parse(readFileSync(cfgPath, "utf8")); if (typeof c.test_cmd === "string" && c.test_cmd.trim()) return c.test_cmd.trim(); } catch {} }
  return existsSync(join(worktree, "package.json")) ? "bun test" : existsSync(join(worktree, "pyproject.toml")) ? "pytest" : null;
}

export function getAncestors(store: TaskStore, task: Task): Task[] {
  const all = new Map(flattenTree(store.getTree()).map((t) => [t.id, t])), chain: Task[] = [], seen = new Set<string>([task.id]);
  for (let p = task.parent_id; p && !seen.has(p);) {
    seen.add(p); const anc = all.get(p); if (!anc) break; chain.unshift(anc); p = anc.parent_id;
  }
  return chain;
}

export function buildSpecText(task: Task, ancestors: Task[] = [], maxChars?: number): string {
  const fmt = (h: string, b: string) => `${h}${b.trim() ? `\n\n${b.trim()}` : ""}`;
  const leaf = fmt(`## Task: ${task.title}`, task.prompt);
  if (maxChars === undefined) return [...ancestors.map((a) => fmt(`## Ancestor Brief: ${a.title}`, a.prompt)), leaf].join("\n\n");
  const clamp = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, Math.max(0, n - 15))}\n...[truncated]`);
  const leafPart = clamp(leaf, maxChars);
  const rem = Math.max(0, maxChars - leafPart.length - 4);
  const share = ancestors.length ? Math.floor(rem / ancestors.length) - 2 : 0;
  const ancParts = share >= 40 ? ancestors.map((a) => clamp(fmt(`## Ancestor Brief: ${a.title}`, a.prompt), share)) : [];
  return [...ancParts, leafPart].join("\n\n");
}

export function buildAgentPrompt(task: Task, ancestors: Task[] = []): string {
  return [
    buildSpecText(task, ancestors), "",
    "Constraints:\n- Read AGENTS.md (and STRATEGY.md / DESIGN-LANGUAGE.md if present) before editing.",
    "- Implement cleanly and minimally on the current git branch; add focused tests covering all acceptance criteria.",
    "- Do NOT run git push or open a PR; the runner handles commit, review, push, and PR creation. No AI attribution.",
  ].join("\n");
}

export function buildPrBody(opts: {
  task: Task; testCmd: string | null; testPassed: boolean;
  reviewStatus: string; reviewSummary?: string; riskyFiles?: string[]; nonTestLines?: number;
}): string {
  const out = [
    `## Summary`, opts.task.prompt.trim() ? opts.task.prompt.trim().slice(0, 600) : opts.task.title, "",
    `## Verification`, `- Task ID: \`${opts.task.id}\``, `- Tests (\`${opts.testCmd ?? "none"}\`): ${opts.testPassed ? "PASS" : "FAIL"}`,
    `- Cross-model review: ${opts.reviewStatus}`,
    ...(opts.nonTestLines !== undefined ? [`- Non-test LOC: ${opts.nonTestLines}`] : []),
    ...(opts.riskyFiles?.length ? [`- Risk paths: ${opts.riskyFiles.join(", ")}`] : []),
    ...(opts.reviewSummary ? ["", "## Review Notes", opts.reviewSummary.slice(0, 800)] : []),
  ];
  const full = out.join("\n");
  return full.split(/\s+/).length > 290 ? full.slice(0, 1800) : full;
}

const logLine = (p: string, m: string) => appendFileSync(p, `[${new Date().toISOString()}] ${m}\n`);
const isCancelled = (s: TaskStore, id: string) => {
  const all = new Map(flattenTree(s.getTree()).map((x) => [x.id, x])), leaf = all.get(id);
  if (!leaf || (leaf.status !== "running" && leaf.status !== "reviewing")) return true;
  for (let p = leaf.parent_id; p;) { const anc = all.get(p); if (!anc || anc.status !== "queued") return true; p = anc.parent_id; }
  return false;
};
const runQuick = (cmd: string[], cwd: string) => {
  const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, stdout: r.stdout.toString().trim(), stderr: r.stderr.toString().trim() };
};

export function formatClaudeStreamLine(line: string): { text: string | null; costUsd?: number } {
  if (!line.trim().startsWith("{")) return { text: line.trim() || null };
  try {
    const ev = JSON.parse(line) as { type?: string; subtype?: string; is_error?: boolean; result?: string; errors?: string[]; total_cost_usd?: number; num_turns?: number; message?: { content?: Array<{ type?: string; name?: string; text?: string; input?: Record<string, unknown> }> } };
    if (ev.type === "assistant" && Array.isArray(ev.message?.content)) {
      const parts = ev.message.content.map((c) => c.type === "tool_use"
        ? `[claude] ${c.name}${(() => { const a = String(c.input?.file_path ?? c.input?.command ?? c.input?.pattern ?? c.input?.path ?? "").replace(/\s+/g, " ").slice(0, 90); return a ? `: ${a}` : ""; })()}`
        : (c.type === "text" && c.text?.trim() ? `[claude] ${c.text.trim().replace(/\s+/g, " ").slice(0, 140)}` : "")).filter(Boolean);
      return { text: parts.length ? parts.join("\n") : null };
    }
    if (ev.type === "result") {
      const cost = typeof ev.total_cost_usd === "number" ? ev.total_cost_usd : undefined;
      const errDetail = ev.is_error ? ` ERROR(${ev.subtype ?? "error"}): ${(ev.errors?.join("; ") || ev.result || "").replace(/\s+/g, " ").slice(0, 220)}` : "";
      return { text: `[claude] finished (${ev.num_turns ?? "?"} turns${cost !== undefined ? `, $${cost.toFixed(2)}` : ""})${errDetail}`, costUsd: cost };
    }
    return { text: null };
  } catch { return { text: line.trim().slice(0, 200) || null }; }
}

export interface SpawnResult { code: number; stdout: string; stderr: string; timedOut?: boolean; cancelled?: boolean; costUsd?: number }

export async function runLogged(opts: {
  cmd: string[]; cwd: string; logPath: string; timeoutMs: number;
  stdinText?: string; env?: Record<string, string | undefined>; checkCancel?: () => boolean; claudeStream?: boolean;
}): Promise<SpawnResult> {
  if (opts.checkCancel?.()) return { code: -1, stdout: "", stderr: "", cancelled: true };
  const useSetsid = process.platform === "linux" && existsSync("/usr/bin/setsid");
  const proc = Bun.spawn(useSetsid ? ["/usr/bin/setsid", ...opts.cmd] : opts.cmd, {
    cwd: opts.cwd, env: { ...process.env, ...opts.env },
    stdin: opts.stdinText !== undefined ? new TextEncoder().encode(opts.stdinText) : "ignore", stdout: "pipe", stderr: "pipe",
  });
  let stdout = "", stderr = "", timedOut = false, cancelled = false, costUsd: number | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const killGroup = (sig: NodeJS.Signals) => { if (useSetsid) { try { process.kill(-proc.pid, sig); } catch {} } try { proc.kill(sig); } catch {} };
  const emitLine = (ln: string) => {
    const r = formatClaudeStreamLine(ln);
    if (r.costUsd !== undefined) costUsd = r.costUsd;
    if (r.text) logLine(opts.logPath, r.text);
  };
  const drain = async (stream: ReadableStream<Uint8Array> | null, isErr: boolean) => {
    if (!stream) return;
    const dec = new TextDecoder(); let buf = "";
    for await (const chunk of stream) {
      const text = dec.decode(chunk, { stream: true });
      if (isErr) { stderr += text; appendFileSync(opts.logPath, text); continue; }
      if (!opts.claudeStream) { stdout += text; appendFileSync(opts.logPath, text); continue; }
      buf += text;
      for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) { emitLine(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
    }
    if (!isErr && opts.claudeStream && buf.trim()) emitLine(buf);
  };
  const terminate = (reason: "timeout" | "cancel") => {
    if (timedOut || cancelled) return;
    if (reason === "timeout") timedOut = true; else cancelled = true;
    logLine(opts.logPath, `Terminating subprocess (${reason})...`);
    killGroup("SIGTERM"); killTimer = setTimeout(() => killGroup("SIGKILL"), 5000);
  };
  const timeoutTimer = setTimeout(() => terminate("timeout"), opts.timeoutMs);
  const cancelTimer = opts.checkCancel ? setInterval(() => { if (opts.checkCancel!()) terminate("cancel"); }, 1000) : undefined;
  const [code] = await Promise.all([proc.exited, drain(proc.stdout, false), drain(proc.stderr, true)]);
  clearTimeout(timeoutTimer); if (cancelTimer) clearInterval(cancelTimer); if (killTimer) clearTimeout(killTimer);
  if (!cancelled && opts.checkCancel?.()) cancelled = true;
  return { code, stdout, stderr, timedOut, cancelled, costUsd };
}

async function notifyTelegram(cfg: WorkerConfig, text: string) {
  if (!cfg.telegramToken || !cfg.telegramChatId) return;
  try { await fetch(`https://api.telegram.org/bot${cfg.telegramToken}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: cfg.telegramChatId, text }) }); } catch {}
}

function defaultAgentCmd(cfg: WorkerConfig, cwd: string): string[] {
  return cfg.builder === "codex"
    ? ["codex", "exec", "--full-auto", "-C", cwd, "-c", `model="${cfg.model}"`, "-c", `model_reasoning_effort="${cfg.effort}"`, "-"]
    : ["claude", "-p", "--dangerously-skip-permissions", "--verbose", "--output-format", "stream-json", ...(cfg.model ? ["--model", cfg.model] : []), ...(cfg.effort ? ["--effort", cfg.effort] : [])];
}

export async function runTask(
  store: TaskStore, task: Task, cfg: WorkerConfig,
  opts?: { dryPublish?: boolean; agentCmd?: (cwd: string) => string[] },
): Promise<Task> {
  const started = Date.now();
  mkdirSync(cfg.reposDir, { recursive: true }); mkdirSync(cfg.worktreesDir, { recursive: true }); mkdirSync(cfg.logsDir, { recursive: true });
  const logPath = join(cfg.logsDir, `${task.id}.log`), branch = `task/${task.id}`;
  const expectedUrl = resolveRepoUrl(task.repo), repoDir = join(cfg.reposDir, sanitizeRepoDirName(task.repo)), worktree = join(cfg.worktreesDir, task.id);
  writeFileSync(logPath, `[${new Date().toISOString()}] === Starting ${task.id}: ${task.title} (${task.repo}) ===\n`);

  const checkCancel = () => isCancelled(store, task.id);
  const current = () => flattenTree(store.getTree()).find((t) => t.id === task.id) ?? task;
  let totalCost = 0;
  const fail = async (notes: string, status: "failed" | "blocked" = "failed", prUrl?: string) => {
    if (checkCancel()) return current();
    logLine(logPath, `FINAL [${status}]: ${notes}`);
    const updated = store.updateTask(task.id, { status, step: null, notes, duration_ms: Date.now() - started, cost_usd: totalCost || null, ...(prUrl ? { pr_url: prUrl } : {}) });
    await notifyTelegram(cfg, `codeflow [${status}] ${task.repo} — ${task.title}\n${notes}${prUrl ? `\n${prUrl}` : ""}`);
    return updated;
  };
  const setStep = (step: string, status?: "running" | "reviewing") => { if (checkCancel()) return false; store.updateTask(task.id, status ? { status, step } : { step }); return true; };
  const runAgent = async (prompt: string) => {
    const r = await runLogged({ cmd: opts?.agentCmd ? opts.agentCmd(worktree) : defaultAgentCmd(cfg, worktree), cwd: worktree, logPath, timeoutMs: cfg.taskTimeoutMs, stdinText: prompt, env: { CODEFLOW_BUILDER: cfg.builder }, checkCancel, claudeStream: !opts?.agentCmd && cfg.builder === "claude" });
    if (r.costUsd !== undefined) { totalCost += r.costUsd; try { store.updateTask(task.id, { cost_usd: totalCost }); } catch {} }
    return r;
  };

  const resuming = task.step === "resume", resumeNote = resuming ? (task.notes || "") : "";
  store.updateTask(task.id, { status: "running", step: "prepare", branch, log_path: logPath, cost_usd: null, notes: null });

  // 1. Prepare mirror + worktree (resumes existing branch when step === "resume")
  if (!existsSync(repoDir)) {
    const c = await runLogged({ cmd: ["git", "clone", expectedUrl, repoDir], cwd: cfg.reposDir, logPath, timeoutMs: 300_000, checkCancel });
    if (c.cancelled) return current(); if (c.code !== 0) return fail(`git clone failed (exit ${c.code})`);
  } else {
    const origin = runQuick(["git", "remote", "get-url", "origin"], repoDir).stdout;
    if (origin !== expectedUrl) return fail(`Checkout origin mismatch: expected '${expectedUrl}', found '${origin}'`);
  }
  const fetchRes = await runLogged({ cmd: ["git", "fetch", "origin", "--prune"], cwd: repoDir, logPath, timeoutMs: 120_000, checkCancel });
  if (fetchRes.cancelled) return current(); if (fetchRes.code !== 0) return fail(`git fetch failed (exit ${fetchRes.code})`);
  const baseRef = runQuick(["git", "rev-parse", "--verify", "--quiet", "origin/main"], repoDir).code === 0 ? "origin/main" : "origin/master";
  const startRef = resuming && runQuick(["git", "rev-parse", "--verify", "--quiet", `origin/${branch}`], repoDir).code === 0 ? `origin/${branch}`
    : (resuming && runQuick(["git", "rev-parse", "--verify", "--quiet", branch], repoDir).code === 0 ? branch : baseRef);
  runQuick(["git", "worktree", "remove", "--force", worktree], repoDir); runQuick(["git", "worktree", "prune"], repoDir);
  const wtRes = await runLogged({ cmd: ["git", "worktree", "add", "-B", branch, worktree, startRef], cwd: repoDir, logPath, timeoutMs: 60_000, checkCancel });
  if (wtRes.cancelled) return current(); if (wtRes.code !== 0) return fail(`git worktree add failed (exit ${wtRes.code})`);

  // 2. Build turn (salvage on timeout if worktree already has changes)
  if (!setStep("build")) return current();
  const ancestors = getAncestors(store, task), reviewSpecText = buildSpecText(task, ancestors, 15_500);
  const prNotes = resuming && task.pr_url ? runQuick(["gh", "pr", "view", task.pr_url, "--json", "body", "--jq", ".body"], worktree).stdout.slice(-3000) : "";
  const buildPrompt = resuming
    ? `${buildAgentPrompt(task, ancestors)}\n\n## Follow-Up Turn (existing branch ${branch})\n${resumeNote}${prNotes ? `\n\n## Existing PR Notes\n${prNotes}` : ""}`
    : buildAgentPrompt(task, ancestors);
  logLine(logPath, `Spawning ${cfg.builder} (${cfg.model}/${cfg.effort}${resuming ? ", resume" : ""})...`);
  const buildRes = await runAgent(buildPrompt);
  if (buildRes.cancelled) return current();
  let salvagedTimeout = false;
  if (buildRes.timedOut) {
    const hasWork = Boolean(runQuick(["git", "status", "--porcelain"], worktree).stdout) || Number(runQuick(["git", "rev-list", "--count", `${baseRef}..HEAD`], worktree).stdout || "0") > 0;
    if (!hasWork) return fail(`Builder timed out after ${Math.round(cfg.taskTimeoutMs / 60_000)}m`);
    logLine(logPath, `Builder timed out after ${Math.round(cfg.taskTimeoutMs / 60_000)}m with changes — checking tests to salvage...`);
    salvagedTimeout = true;
  } else if (buildRes.code !== 0) return fail(`Builder exited ${buildRes.code}`);

  // 3. Test (with max 1 targeted fix turn, skipped if salvaging from timeout)
  if (!setStep("test")) return current();
  const testCmd = detectTestCmd(worktree);
  const runTests = async () => testCmd
    ? (logLine(logPath, `Running tests: ${testCmd}`), runLogged({ cmd: ["bash", "-eu", "-o", "pipefail", "-c", testCmd], cwd: worktree, logPath, timeoutMs: 600_000, checkCancel }))
    : { code: 0, stdout: "", stderr: "", cancelled: checkCancel() };
  let testRes = await runTests();
  if (testRes.cancelled) return current();
  if (testRes.code !== 0) {
    if (salvagedTimeout) return fail(`Builder timed out after ${Math.round(cfg.taskTimeoutMs / 60_000)}m and salvaged worktree failed tests (exit ${testRes.code})`);
    logLine(logPath, "Tests failed — running 1 targeted fix turn...");
    const fixRes = await runAgent(`Tests failed for \`${testCmd}\`. Fix failures cleanly without weakening assertions.\n\nOutput:\n${`${testRes.stdout}\n${testRes.stderr}`.slice(-4000)}`);
    if (fixRes.cancelled) return current(); if (fixRes.code !== 0) return fail(`Test fix turn failed (exit ${fixRes.code})`);
    testRes = await runTests();
    if (testRes.cancelled) return current(); if (testRes.code !== 0) return fail(`Tests still failing after fix turn (exit ${testRes.code})`);
  }

  const commitAll = (msg: string): string | null => {
    if (!runQuick(["git", "status", "--porcelain"], worktree).stdout) return null;
    const a = runQuick(["git", "add", "-A"], worktree); if (a.code !== 0) return `git add failed: ${a.stderr.slice(0, 160)}`;
    const c = runQuick(["git", "commit", "-m", msg], worktree); if (c.code !== 0) return `git commit failed: ${c.stderr.slice(0, 160)}`;
    return runQuick(["git", "status", "--porcelain"], worktree).stdout ? "Worktree remained dirty after commit" : null;
  };
  const cmErr = commitAll(task.title.slice(0, 72)); if (cmErr) return fail(cmErr);
  if (Number(runQuick(["git", "rev-list", "--count", `${baseRef}..HEAD`], worktree).stdout || "0") === 0) return fail("No code changes were produced");

  // 4. Cross-model review (fail-closed; max 1 fix turn + 1 delta re-review)
  if (!setStep("review")) return current();
  const reviewer = cfg.builder === "claude" ? "codex" : "claude";
  let reviewStatus = "", reviewSummary = "", riskyFiles: string[] = [], nonTestLines: number | undefined, reviewBlocked = salvagedTimeout && !testCmd;
  const checkRes = runQuick(["bun", cfg.reviewDiffPath, "--base", baseRef, "--check-only", "--json", "--cwd", worktree], worktree);
  let check: { status?: string; reason?: string; riskyFiles?: string[]; nonTestLines?: number } | null = null;
  if (checkRes.code === 0) { try { check = JSON.parse(checkRes.stdout); } catch {} }
  if (!check || (check.status !== "SKIPPED" && check.status !== "REQUIRED")) {
    reviewStatus = `ERROR (review-diff check failed: exit ${checkRes.code})`; reviewSummary = checkRes.stderr.slice(-600); reviewBlocked = true;
  } else {
    riskyFiles = check.riskyFiles ?? []; nonTestLines = check.nonTestLines;
    if (check.status === "SKIPPED" && !salvagedTimeout) { reviewStatus = `SKIPPED (${check.reason ?? "below-threshold"})`; }
    else {
      if (!setStep("review", "reviewing")) return current();
      const specDir = mkdtempSync(join(tmpdir(), "cf-spec-")), specFile = join(specDir, "spec.md");
      writeFileSync(specFile, reviewSpecText, { mode: 0o600, flag: "wx" });
      const runReview = () => runLogged({
        cmd: ["bun", cfg.reviewDiffPath, "--base", baseRef, "--reviewer", reviewer, "--spec", specFile, "--max-kb", String(cfg.reviewMaxKb), ...(salvagedTimeout ? ["--force"] : []), "--cwd", worktree],
        cwd: worktree, logPath, timeoutMs: 900_000, env: { CODEFLOW_BUILDER: cfg.builder }, checkCancel,
      });
      try {
        let rev = await runReview();
        if (rev.cancelled) return current();
        if (rev.code === 0) { reviewStatus = `PASS (${reviewer})`; reviewSummary = rev.stdout.slice(-1200); }
        else if (rev.code === 1) {
          logLine(logPath, `Cross-model review (${reviewer}) found CRITICALs — 1 fix turn + delta re-review...`);
          const fixRes = await runAgent(`Address all [CRITICAL] findings from the review below, keeping diff minimal.\n\n${rev.stdout.slice(-6000)}`);
          if (fixRes.cancelled) return current();
          const retest = await runTests();
          if (retest.cancelled) return current(); if (retest.code !== 0) return fail(`Tests broke after review fix turn (exit ${retest.code})`);
          const fixCmErr = commitAll(`fix: address ${reviewer} review findings`); if (fixCmErr) return fail(fixCmErr);
          rev = await runReview(); if (rev.cancelled) return current();
          reviewSummary = rev.stdout.slice(-1200);
          if (rev.code === 0) reviewStatus = `PASS after 1 fix round (${reviewer})`;
          else { reviewStatus = `BLOCKED after 1 fix round (${reviewer})`; reviewBlocked = true; }
        } else { reviewStatus = `ERROR (${reviewer} exit ${rev.code})`; reviewSummary = rev.stderr.slice(-600); reviewBlocked = true; }
      } finally { rmSync(specDir, { recursive: true, force: true }); }
    }
  }

  // 5. Publish branch + PR (require clean worktree & not cancelled)
  if (!setStep("publish")) return current();
  if (runQuick(["git", "status", "--porcelain"], worktree).stdout) return fail("Refusing to publish dirty worktree");
  const prBody = buildPrBody({ task, testCmd, testPassed: true, reviewStatus, reviewSummary, riskyFiles, nonTestLines });
  let prUrl = "";
  if (!opts?.dryPublish) {
    const pushRes = await runLogged({ cmd: ["git", "push", "-u", "origin", branch, "--force-with-lease"], cwd: worktree, logPath, timeoutMs: 120_000, checkCancel });
    if (pushRes.cancelled) return current(); if (pushRes.code !== 0) return fail(`git push failed (exit ${pushRes.code})`);
    if (checkCancel()) return current();
    const existing = runQuick(["gh", "pr", "view", branch, "--json", "url,number,state,isDraft"], worktree);
    let reused = false;
    if (existing.code === 0 && existing.stdout) {
      const { url, number, state, isDraft } = JSON.parse(existing.stdout) as { url: string; number: number; state: string; isDraft: boolean };
      if (state === "OPEN") {
        reused = true; prUrl = url;
        if (SLUG_RE.test(task.repo)) runQuick(["gh", "api", "-X", "PATCH", `repos/${task.repo}/pulls/${number}`, "-f", `title=${task.title}`, "-f", `body=${prBody}`], worktree);
        if (reviewBlocked && !isDraft && runQuick(["gh", "pr", "ready", "--undo", prUrl], worktree).code !== 0) return fail("Failed to convert PR to draft", "blocked", prUrl);
        if (!reviewBlocked && isDraft && runQuick(["gh", "pr", "ready", prUrl], worktree).code !== 0) return fail("Failed to mark draft PR ready", "blocked", prUrl);
      }
    }
    if (!reused) {
      const prRes = await runLogged({ cmd: ["gh", "pr", "create", "--head", branch, "--title", task.title, "--body", prBody, ...(reviewBlocked ? ["--draft"] : [])], cwd: worktree, logPath, timeoutMs: 60_000, checkCancel });
      if (prRes.cancelled) return current(); if (prRes.code !== 0) return fail(`gh pr create failed: ${prRes.stderr.slice(0, 200)}`);
      prUrl = prRes.stdout.trim().split("\n").pop()?.trim() || "";
    }
  }

  if (checkCancel()) return current();
  const finalNotes = salvagedTimeout ? `${reviewStatus} (salvaged after timeout)` : reviewStatus;
  if (reviewBlocked) return fail(`Unresolved review findings (${finalNotes})`, "blocked", prUrl);
  const doneTask = store.updateTask(task.id, { status: "pr_open", step: null, pr_url: prUrl || null, branch, duration_ms: Date.now() - started, cost_usd: totalCost || null, notes: finalNotes });
  logLine(logPath, `PR OPEN: ${prUrl || "(dryPublish)"}`);
  await notifyTelegram(cfg, `codeflow [PR ready] ${task.repo} — ${task.title}\n${finalNotes}\n${prUrl}`);
  return doneTask;
}

async function runAsyncBounded(cmd: string[], cwd: string, timeoutMs = 15_000) {
  const proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const t = setTimeout(() => { try { proc.kill("SIGTERM"); } catch {} }, timeoutMs);
  const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  clearTimeout(t); return { code, stdout: stdout.trim() };
}

export async function reconcileOpenPrs(store: TaskStore, cfg: WorkerConfig) {
  for (const t of flattenTree(store.getTree()).filter((x) => (x.status === "pr_open" || x.status === "blocked") && x.pr_url)) {
    const res = await runAsyncBounded(["gh", "pr", "view", t.pr_url!, "--json", "state"], cfg.reposDir);
    if (res.code !== 0) continue;
    try {
      const { state } = JSON.parse(res.stdout) as { state?: string };
      if (state !== "MERGED" && state !== "CLOSED") continue;
      const repoDir = join(cfg.reposDir, sanitizeRepoDirName(t.repo));
      if (existsSync(repoDir)) {
        await runAsyncBounded(["git", "worktree", "remove", "--force", join(cfg.worktreesDir, t.id)], repoDir);
        await runAsyncBounded(["git", "worktree", "prune"], repoDir);
      }
      store.updateTask(t.id, state === "MERGED" ? { status: "done", step: null, notes: "PR merged on GitHub" } : { status: "failed", step: null, notes: "PR closed without merge" });
    } catch {}
  }
}

export function recoverInterrupted(store: TaskStore) {
  for (const t of flattenTree(store.getTree())) if (t.status === "running" || t.status === "reviewing") store.updateTask(t.id, { status: "failed", step: null, notes: "Interrupted by worker restart" });
}

async function main() {
  const cfg = loadWorkerConfig();
  mkdirSync(cfg.reposDir, { recursive: true }); mkdirSync(cfg.worktreesDir, { recursive: true }); mkdirSync(cfg.logsDir, { recursive: true });
  const store = new SqliteTaskStore(); recoverInterrupted(store);
  console.log(`codeflow worker started (builder=${cfg.builder}, model=${cfg.model}, maxConcurrent=${cfg.maxConcurrent})`);
  const activeRepos = new Set<string>();
  const tick = () => {
    if (activeRepos.size >= cfg.maxConcurrent) return;
    for (const task of store.listReady()) {
      if (activeRepos.size >= cfg.maxConcurrent) break;
      if (activeRepos.has(task.repo)) continue;
      activeRepos.add(task.repo);
      runTask(store, task, cfg).catch((err) => { try { store.updateTask(task.id, { status: "failed", step: null, notes: String(err).slice(0, 300) }); } catch {} }).finally(() => activeRepos.delete(task.repo));
    }
  };
  let reconciling = false;
  setInterval(tick, cfg.pollMs);
  setInterval(() => { if (!reconciling) { reconciling = true; reconcileOpenPrs(store, cfg).catch(() => {}).finally(() => { reconciling = false; }); } }, cfg.reconcileMs);
  tick();
}

if (import.meta.main) main().catch((err) => { console.error(err); process.exit(1); });
