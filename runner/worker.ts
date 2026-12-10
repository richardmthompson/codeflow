#!/usr/bin/env bun
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { flattenTree, SqliteTaskStore, type Task, type TaskStore } from "./store.ts";

export interface WorkerConfig {
  reposDir: string; worktreesDir: string; logsDir: string; reviewDiffPath: string;
  builder: "claude" | "codex"; model: string; effort: string;
  pollMs: number; reconcileMs: number; taskTimeoutMs: number; maxConcurrent: number;
  telegramToken?: string; telegramChatId?: string;
}

export function loadWorkerConfig(env: Record<string, string | undefined> = process.env): WorkerConfig {
  const home = homedir();
  const builder = env.CODEFLOW_BUILDER === "codex" ? "codex" : "claude";
  return {
    reposDir: env.CODEFLOW_REPOS_DIR || join(home, "repos"),
    worktreesDir: env.CODEFLOW_WORKTREES_DIR || join(home, "worktrees"),
    logsDir: env.CODEFLOW_LOGS_DIR || join(home, ".codeflow", "logs"),
    reviewDiffPath: env.CODEFLOW_REVIEW_DIFF || join(import.meta.dir, "../bin/review-diff.ts"),
    builder,
    model: env.CODEFLOW_MODEL || (builder === "claude" ? "sonnet" : "gpt-5.4"),
    effort: env.CODEFLOW_EFFORT || "high",
    pollMs: Number(env.CODEFLOW_POLL_MS) || 5000,
    reconcileMs: Number(env.CODEFLOW_RECONCILE_MS) || 60_000,
    taskTimeoutMs: Number(env.CODEFLOW_TASK_TIMEOUT_MS) || 1_800_000,
    maxConcurrent: Math.max(1, Number(env.CODEFLOW_MAX_CONCURRENT) || 2),
    telegramToken: env.CODEFLOW_TELEGRAM_TOKEN,
    telegramChatId: env.CODEFLOW_TELEGRAM_CHAT_ID,
  };
}

const SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
export function sanitizeRepoDirName(repo: string): string {
  if (SLUG_RE.test(repo)) return repo.replace("/", "__");
  if (repo.startsWith("/") && existsSync(repo)) return basename(repo).replace(/[^A-Za-z0-9._-]/g, "_");
  throw new Error(`Invalid repo identifier: '${repo}' (expected 'owner/name')`);
}
export function resolveRepoUrl(repo: string): string {
  if (SLUG_RE.test(repo)) return `https://github.com/${repo}.git`;
  if (repo.startsWith("/") && existsSync(repo)) return repo;
  throw new Error(`Invalid repo identifier: '${repo}'`);
}

export function detectTestCmd(worktree: string): string | null {
  const cfgPath = join(worktree, ".codeflow.json");
  if (existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      if (typeof cfg.test_cmd === "string" && cfg.test_cmd.trim()) return cfg.test_cmd.trim();
    } catch {}
  }
  if (existsSync(join(worktree, "package.json"))) return "bun test";
  if (existsSync(join(worktree, "pyproject.toml"))) return "pytest";
  return null;
}

export function buildAgentPrompt(task: Task, parent?: Task | null): string {
  const lines = [`Task: ${task.title}`];
  if (task.prompt.trim()) lines.push("", task.prompt.trim());
  if (parent) {
    lines.push("", `Parent context: ${parent.title}`);
    if (parent.prompt.trim()) lines.push(parent.prompt.trim());
  }
  lines.push(
    "", "Constraints:",
    "- Implement cleanly and minimally on the current git branch; add focused tests.",
    "- Do NOT run git push or open a PR; the runner handles commit, review, push, and PR creation.",
    "- No AI attribution in code or comments.",
  );
  return lines.join("\n");
}

export function buildPrBody(opts: {
  task: Task; testCmd: string | null; testPassed: boolean;
  reviewStatus: string; reviewSummary?: string; riskyFiles?: string[]; nonTestLines?: number;
}): string {
  const out = [
    `## Summary`, opts.task.prompt.trim() ? opts.task.prompt.trim().slice(0, 600) : opts.task.title, "",
    `## Verification`, `- Task ID: \`${opts.task.id}\``,
    `- Tests (\`${opts.testCmd ?? "none"}\`): ${opts.testPassed ? "PASS" : "FAIL"}`,
    `- Cross-model review: ${opts.reviewStatus}`,
  ];
  if (opts.nonTestLines !== undefined) out.push(`- Non-test LOC: ${opts.nonTestLines}`);
  if (opts.riskyFiles?.length) out.push(`- Risk paths: ${opts.riskyFiles.join(", ")}`);
  if (opts.reviewSummary) out.push("", "## Review Notes", opts.reviewSummary.slice(0, 800));
  const full = out.join("\n");
  return full.split(/\s+/).length > 290 ? full.slice(0, 1800) : full;
}

const logLine = (logPath: string, msg: string) => appendFileSync(logPath, `[${new Date().toISOString()}] ${msg}\n`);
const isCancelled = (store: TaskStore, id: string) => {
  const t = flattenTree(store.getTree()).find((x) => x.id === id);
  return !t || (t.status !== "running" && t.status !== "reviewing");
};
const runQuick = (cmd: string[], cwd: string) => {
  const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, stdout: r.stdout.toString().trim(), stderr: r.stderr.toString().trim() };
};

export interface SpawnResult { code: number; stdout: string; stderr: string; timedOut?: boolean; cancelled?: boolean }

export async function runLogged(opts: {
  cmd: string[]; cwd: string; logPath: string; timeoutMs: number;
  stdinText?: string; env?: Record<string, string | undefined>; checkCancel?: () => boolean;
}): Promise<SpawnResult> {
  const useSetsid = process.platform === "linux" && existsSync("/usr/bin/setsid");
  const proc = Bun.spawn(useSetsid ? ["/usr/bin/setsid", ...opts.cmd] : opts.cmd, {
    cwd: opts.cwd, env: { ...process.env, ...opts.env },
    stdin: opts.stdinText !== undefined ? new TextEncoder().encode(opts.stdinText) : "ignore",
    stdout: "pipe", stderr: "pipe",
  });
  let stdout = "", stderr = "", timedOut = false, cancelled = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const killGroup = (sig: NodeJS.Signals) => {
    if (useSetsid) { try { process.kill(-proc.pid, sig); } catch {} }
    try { proc.kill(sig); } catch {}
  };
  const drain = async (stream: ReadableStream<Uint8Array> | null, isErr: boolean) => {
    if (!stream) return;
    const dec = new TextDecoder();
    for await (const chunk of stream) {
      const text = dec.decode(chunk, { stream: true });
      if (isErr) stderr += text; else stdout += text;
      appendFileSync(opts.logPath, text);
    }
  };
  const terminate = (reason: "timeout" | "cancel") => {
    if (timedOut || cancelled) return;
    if (reason === "timeout") timedOut = true; else cancelled = true;
    logLine(opts.logPath, `Terminating subprocess (${reason})...`);
    killGroup("SIGTERM");
    killTimer = setTimeout(() => killGroup("SIGKILL"), 5000);
  };
  const timeoutTimer = setTimeout(() => terminate("timeout"), opts.timeoutMs);
  const cancelTimer = opts.checkCancel ? setInterval(() => { if (opts.checkCancel!()) terminate("cancel"); }, 2000) : undefined;
  const [code] = await Promise.all([proc.exited, drain(proc.stdout, false), drain(proc.stderr, true)]);
  clearTimeout(timeoutTimer);
  if (cancelTimer) clearInterval(cancelTimer);
  if (killTimer) clearTimeout(killTimer);
  return { code, stdout, stderr, timedOut, cancelled };
}

async function notifyTelegram(cfg: WorkerConfig, text: string) {
  if (!cfg.telegramToken || !cfg.telegramChatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${cfg.telegramToken}/sendMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: cfg.telegramChatId, text }),
    });
  } catch {}
}

function defaultAgentCmd(cfg: WorkerConfig, cwd: string): string[] {
  if (cfg.builder === "codex") {
    return ["codex", "exec", "--full-auto", "-C", cwd, "-c", `model="${cfg.model}"`, "-c", `model_reasoning_effort="${cfg.effort}"`, "-"];
  }
  const cmd = ["claude", "-p", "--dangerously-skip-permissions"];
  if (cfg.model) cmd.push("--model", cfg.model);
  if (cfg.effort) cmd.push("--effort", cfg.effort);
  return cmd;
}

export async function runTask(
  store: TaskStore, task: Task, cfg: WorkerConfig,
  opts?: { dryPublish?: boolean; agentCmd?: (cwd: string) => string[] },
): Promise<Task> {
  const started = Date.now();
  mkdirSync(cfg.reposDir, { recursive: true });
  mkdirSync(cfg.worktreesDir, { recursive: true });
  mkdirSync(cfg.logsDir, { recursive: true });
  const logPath = join(cfg.logsDir, `${task.id}.log`);
  const branch = `task/${task.id}`;
  const repoDir = join(cfg.reposDir, sanitizeRepoDirName(task.repo));
  const worktree = join(cfg.worktreesDir, task.id);
  writeFileSync(logPath, `[${new Date().toISOString()}] === Starting ${task.id}: ${task.title} (${task.repo}) ===\n`);

  const checkCancel = () => isCancelled(store, task.id);
  const fail = async (notes: string, status: "failed" | "blocked" = "failed", prUrl?: string) => {
    if (checkCancel()) return flattenTree(store.getTree()).find((t) => t.id === task.id) ?? task;
    logLine(logPath, `FINAL [${status}]: ${notes}`);
    const updated = store.updateTask(task.id, {
      status, step: null, notes, duration_ms: Date.now() - started, ...(prUrl ? { pr_url: prUrl } : {}),
    });
    await notifyTelegram(cfg, `codeflow [${status}] ${task.repo} — ${task.title}\n${notes}${prUrl ? `\n${prUrl}` : ""}`);
    return updated;
  };
  const runAgent = (prompt: string) => runLogged({
    cmd: opts?.agentCmd ? opts.agentCmd(worktree) : defaultAgentCmd(cfg, worktree),
    cwd: worktree, logPath, timeoutMs: cfg.taskTimeoutMs,
    stdinText: prompt, env: { CODEFLOW_BUILDER: cfg.builder }, checkCancel,
  });

  store.updateTask(task.id, { status: "running", step: "prepare", branch, log_path: logPath, notes: null });

  // 1. Prepare mirror + fresh worktree
  if (!existsSync(repoDir)) {
    const c = await runLogged({ cmd: ["git", "clone", resolveRepoUrl(task.repo), repoDir], cwd: cfg.reposDir, logPath, timeoutMs: 300_000, checkCancel });
    if (c.cancelled) return task;
    if (c.code !== 0) return fail(`git clone failed (exit ${c.code})`);
  }
  const fetchRes = await runLogged({ cmd: ["git", "fetch", "origin", "--prune"], cwd: repoDir, logPath, timeoutMs: 120_000, checkCancel });
  if (fetchRes.cancelled) return task;
  if (fetchRes.code !== 0) return fail(`git fetch failed (exit ${fetchRes.code})`);

  const baseRef = runQuick(["git", "rev-parse", "--verify", "--quiet", "origin/main"], repoDir).code === 0 ? "origin/main" : "origin/master";
  runQuick(["git", "worktree", "remove", "--force", worktree], repoDir);
  runQuick(["git", "worktree", "prune"], repoDir);
  const wtRes = await runLogged({ cmd: ["git", "worktree", "add", "-B", branch, worktree, baseRef], cwd: repoDir, logPath, timeoutMs: 60_000, checkCancel });
  if (wtRes.cancelled) return task;
  if (wtRes.code !== 0) return fail(`git worktree add failed (exit ${wtRes.code})`);

  // 2. Build turn
  store.updateTask(task.id, { step: "build" });
  const parent = task.parent_id ? flattenTree(store.getTree()).find((t) => t.id === task.parent_id) : null;
  logLine(logPath, `Spawning ${cfg.builder} (${cfg.model}/${cfg.effort})...`);
  const buildRes = await runAgent(buildAgentPrompt(task, parent));
  if (buildRes.cancelled) return task;
  if (buildRes.timedOut) return fail(`Builder timed out after ${Math.round(cfg.taskTimeoutMs / 60_000)}m`);
  if (buildRes.code !== 0) return fail(`Builder exited ${buildRes.code}`);

  // 3. Test (with max 1 targeted fix turn)
  store.updateTask(task.id, { step: "test" });
  const testCmd = detectTestCmd(worktree);
  const runTests = async () => {
    if (!testCmd) return { code: 0, stdout: "", stderr: "", cancelled: false };
    logLine(logPath, `Running tests: ${testCmd}`);
    return runLogged({ cmd: ["bash", "-eu", "-o", "pipefail", "-c", testCmd], cwd: worktree, logPath, timeoutMs: 600_000, checkCancel });
  };
  let testRes = await runTests();
  if (testRes.cancelled) return task;
  if (testRes.code !== 0) {
    logLine(logPath, "Tests failed — running 1 targeted fix turn...");
    const tail = `${testRes.stdout}\n${testRes.stderr}`.slice(-4000);
    const fixRes = await runAgent(`Tests failed for \`${testCmd}\`. Fix failures cleanly without weakening assertions.\n\nOutput:\n${tail}`);
    if (fixRes.cancelled) return task;
    if (fixRes.code !== 0) return fail(`Test fix turn failed (exit ${fixRes.code})`);
    testRes = await runTests();
    if (testRes.cancelled) return task;
    if (testRes.code !== 0) return fail(`Tests still failing after fix turn (exit ${testRes.code})`);
  }

  const commitChanges = (msg: string) => {
    if (!runQuick(["git", "status", "--porcelain"], worktree).stdout) return false;
    runQuick(["git", "add", "-A"], worktree);
    return runQuick(["git", "commit", "-m", msg], worktree).code === 0;
  };
  commitChanges(task.title.slice(0, 72));
  if (Number(runQuick(["git", "rev-list", "--count", `${baseRef}..HEAD`], worktree).stdout || "0") === 0) {
    return fail("No code changes were produced");
  }

  // 4. Cross-model review (max 1 fix turn + 1 delta re-review)
  store.updateTask(task.id, { step: "review" });
  const reviewer = cfg.builder === "claude" ? "codex" : "claude";
  let reviewStatus = "SKIPPED", reviewSummary = "", riskyFiles: string[] = [], nonTestLines: number | undefined;
  let reviewBlocked = false;
  const checkRes = runQuick(["bun", cfg.reviewDiffPath, "--base", baseRef, "--check-only", "--json", "--cwd", worktree], worktree);
  if (checkRes.code === 0) {
    try {
      const check = JSON.parse(checkRes.stdout);
      riskyFiles = check.riskyFiles ?? [];
      nonTestLines = check.nonTestLines;
      if (check.status === "REQUIRED") {
        store.updateTask(task.id, { status: "reviewing", step: "review" });
        const runReview = () => runLogged({
          cmd: ["bun", cfg.reviewDiffPath, "--base", baseRef, "--reviewer", reviewer, "--cwd", worktree],
          cwd: worktree, logPath, timeoutMs: 900_000, env: { CODEFLOW_BUILDER: cfg.builder }, checkCancel,
        });
        let rev = await runReview();
        if (rev.cancelled) return task;
        if (rev.code === 0) { reviewStatus = `PASS (${reviewer})`; reviewSummary = rev.stdout.slice(-1200); }
        else if (rev.code === 1) {
          logLine(logPath, `Cross-model review (${reviewer}) found CRITICALs — 1 fix turn + delta re-review...`);
          const fixRes = await runAgent(`Address all [CRITICAL] findings from the review below, keeping diff minimal.\n\n${rev.stdout.slice(-6000)}`);
          if (fixRes.cancelled) return task;
          const retest = await runTests();
          if (retest.cancelled) return task;
          if (retest.code !== 0) return fail(`Tests broke after review fix turn (exit ${retest.code})`);
          commitChanges(`fix: address ${reviewer} review findings`);
          rev = await runReview();
          if (rev.cancelled) return task;
          reviewSummary = rev.stdout.slice(-1200);
          if (rev.code === 0) reviewStatus = `PASS after 1 fix round (${reviewer})`;
          else { reviewStatus = `BLOCKED after 1 fix round (${reviewer})`; reviewBlocked = true; }
        } else { reviewStatus = `ERROR (${reviewer} exit ${rev.code})`; reviewSummary = rev.stderr.slice(-600); reviewBlocked = true; }
      } else reviewStatus = `SKIPPED (${check.reason})`;
    } catch { reviewStatus = "SKIPPED (parse)"; }
  }

  // 5. Publish branch + PR
  store.updateTask(task.id, { step: "publish" });
  const prBody = buildPrBody({ task, testCmd, testPassed: true, reviewStatus, reviewSummary, riskyFiles, nonTestLines });
  let prUrl = "";
  if (!opts?.dryPublish) {
    const pushRes = await runLogged({ cmd: ["git", "push", "-u", "origin", branch, "--force-with-lease"], cwd: worktree, logPath, timeoutMs: 120_000, checkCancel });
    if (pushRes.cancelled) return task;
    if (pushRes.code !== 0) return fail(`git push failed (exit ${pushRes.code})`);
    const existing = runQuick(["gh", "pr", "view", branch, "--json", "url,number"], worktree);
    if (existing.code === 0 && existing.stdout) {
      const { url, number } = JSON.parse(existing.stdout) as { url: string; number: number };
      prUrl = url;
      if (SLUG_RE.test(task.repo)) {
        runQuick(["gh", "api", "-X", "PATCH", `repos/${task.repo}/pulls/${number}`, "-f", `title=${task.title}`, "-f", `body=${prBody}`], worktree);
      }
    } else {
      const prArgs = ["gh", "pr", "create", "--head", branch, "--title", task.title, "--body", prBody];
      if (reviewBlocked) prArgs.push("--draft");
      const prRes = await runLogged({ cmd: prArgs, cwd: worktree, logPath, timeoutMs: 60_000, checkCancel });
      if (prRes.code !== 0) return fail(`gh pr create failed: ${prRes.stderr.slice(0, 200)}`);
      prUrl = prRes.stdout.trim().split("\n").pop()?.trim() || "";
    }
  }

  if (reviewBlocked) return fail(`Unresolved review findings (${reviewStatus})`, "blocked", prUrl);
  const doneTask = store.updateTask(task.id, {
    status: "pr_open", step: null, pr_url: prUrl || null, branch, duration_ms: Date.now() - started, notes: reviewStatus,
  });
  logLine(logPath, `PR OPEN: ${prUrl || "(dryPublish)"}`);
  await notifyTelegram(cfg, `codeflow [PR ready] ${task.repo} — ${task.title}\n${reviewStatus}\n${prUrl}`);
  return doneTask;
}

export function reconcileOpenPrs(store: TaskStore, cfg: WorkerConfig) {
  for (const t of flattenTree(store.getTree()).filter((x) => x.status === "pr_open" && x.pr_url)) {
    const res = runQuick(["gh", "pr", "view", t.pr_url!, "--json", "state"], cfg.reposDir);
    if (res.code !== 0) continue;
    try {
      const { state } = JSON.parse(res.stdout) as { state?: string };
      if (state === "MERGED" || state === "CLOSED") {
        const repoDir = join(cfg.reposDir, sanitizeRepoDirName(t.repo));
        if (existsSync(repoDir)) {
          runQuick(["git", "worktree", "remove", "--force", join(cfg.worktreesDir, t.id)], repoDir);
          runQuick(["git", "worktree", "prune"], repoDir);
        }
        store.updateTask(t.id, state === "MERGED"
          ? { status: "done", step: null, notes: "PR merged on GitHub" }
          : { status: "failed", step: null, notes: "PR closed without merge" });
      }
    } catch {}
  }
}

export function recoverInterrupted(store: TaskStore) {
  for (const t of flattenTree(store.getTree())) {
    if (t.status === "running" || t.status === "reviewing") {
      store.updateTask(t.id, { status: "failed", step: null, notes: "Interrupted by worker restart" });
    }
  }
}

async function main() {
  const cfg = loadWorkerConfig();
  mkdirSync(cfg.reposDir, { recursive: true });
  mkdirSync(cfg.worktreesDir, { recursive: true });
  mkdirSync(cfg.logsDir, { recursive: true });
  const store = new SqliteTaskStore();
  recoverInterrupted(store);
  console.log(`codeflow worker started (builder=${cfg.builder}, model=${cfg.model}, maxConcurrent=${cfg.maxConcurrent})`);

  const activeRepos = new Set<string>();
  const tick = () => {
    if (activeRepos.size >= cfg.maxConcurrent) return;
    for (const task of store.listReady()) {
      if (activeRepos.size >= cfg.maxConcurrent) break;
      if (activeRepos.has(task.repo)) continue;
      activeRepos.add(task.repo);
      runTask(store, task, cfg)
        .catch((err) => { try { store.updateTask(task.id, { status: "failed", step: null, notes: String(err).slice(0, 300) }); } catch {} })
        .finally(() => activeRepos.delete(task.repo));
    }
  };
  setInterval(tick, cfg.pollMs);
  setInterval(() => reconcileOpenPrs(store, cfg), cfg.reconcileMs);
  tick();
}

if (import.meta.main) main().catch((err) => { console.error(err); process.exit(1); });
