import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteTaskStore } from "../runner/store.ts";
import { buildQueueView, createUiServer, importPlan, resolveSafeLogPath } from "../runner/ui.ts";
import { buildPrBody, buildSpecText, formatClaudeStreamLine, getAncestors, loadWorkerConfig, recoverInterrupted, runTask, sanitizeRepoDirName } from "../runner/worker.ts";
import { formatStatus, formatTree, parseRepoFromRemote, resolvePlanFiles } from "../runner/cli.ts";

describe("SqliteTaskStore", () => {
  test("enforces leaf readiness, ancestor prerequisites, cycle rejection, transactional rollback, and parent reopen", () => {
    const store = new SqliteTaskStore(":memory:");
    const prereq = store.createTask({ repo: "o/r", title: "Prerequisite" });
    const epic = store.createTask({ repo: "o/r", title: "Epic feature", blocked_by: [prereq.id] });
    const c1 = store.createTask({ repo: "o/r", title: "Slice 1", parent_id: epic.id, priority: 20 });
    const c2 = store.createTask({ repo: "o/r", title: "Slice 2", parent_id: epic.id, blocked_by: [c1.id], priority: 10 });
    const followUp = store.createTask({ repo: "o/r", title: "Follow up", blocked_by: [epic.id] });

    // Only prereq is ready; c1 cannot bypass epic's blocker
    expect(store.listReady().map((t) => t.id)).toEqual([prereq.id]);

    // Transactional rollback on invalid blocker
    const countBefore = store.getTree().length;
    expect(() => store.createTask({ repo: "o/r", title: "Orphan", blocked_by: ["cf-missing"] })).toThrow(/not found/);
    expect(store.getTree().length).toBe(countBefore);

    // Cycle detection: self, direct, transitive, child->parent, AND parent->child inherited cycle
    expect(() => store.addDep(c1.id, c1.id)).toThrow(/itself/);
    expect(() => store.addDep(c1.id, c2.id)).toThrow(/cycle/i);
    expect(() => store.addDep(c1.id, epic.id)).toThrow(/cycle/i);
    expect(() => store.addDep(epic.id, c1.id)).toThrow(/cycle/i);

    // Reject subdividing active/PR-bearing tasks
    const active = store.createTask({ repo: "o/r", title: "Active" });
    store.updateTask(active.id, { status: "running" });
    expect(() => store.createTask({ repo: "o/r", title: "Sub", parent_id: active.id })).toThrow(/Cannot subdivide/);

    // Completing prereq unblocks c1
    store.updateTask(prereq.id, { status: "done" });
    expect(store.listReady().map((t) => t.id)).toEqual([c1.id]);

    // Completing c1 -> c2 auto-completes epic and unblocks followUp
    store.updateTask(c1.id, { status: "done" });
    store.updateTask(c2.id, { status: "done" });
    expect(store.getTree(epic.id)[0].status).toBe("done");
    expect(store.listReady().map((t) => t.id)).toEqual([followUp.id]);

    // Retrying a completed child reopens epic and re-blocks followUp
    store.updateTask(c2.id, { status: "queued" });
    expect(store.getTree(epic.id)[0].status).toBe("queued");
    expect(store.listReady().map((t) => t.id)).toEqual([c2.id]);
    store.close();
  });

  test("rejects invalid status and missing parent", () => {
    const store = new SqliteTaskStore(":memory:");
    expect(() => store.createTask({ repo: "o/r", title: "Bad", parent_id: "cf-nope" })).toThrow(/not found/);
    const t = store.createTask({ repo: "o/r", title: "Valid" });
    expect(() => store.updateTask(t.id, { status: "bogus" as never })).toThrow(/Invalid status/);
    store.close();
  });
});

describe("Queue UI & HTTP API", () => {
  test("serves Whose Turn grouping, blocks arbitrary log_path/symlink reads, and streams SSE logs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-ui-"));
    const logsDir = join(dir, "logs");
    mkdirSync(logsDir, { recursive: true });
    const store = new SqliteTaskStore(join(dir, "q.db"));
    const srv = createUiServer(store, { host: "127.0.0.1", port: 0, logsDir });
    const base = `http://127.0.0.1:${srv.port}`;
    try {
      expect((await fetch(`${base}/`)).status).toBe(200);
      const created = await (await fetch(`${base}/api/tasks`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ repo: "richardmthompson/codeflow", title: "Ship UI", prompt: "Build queue" }),
      })).json();

      // Reject unpatchable internal fields, non-numeric priorities, cross-origin CSRF, and text/plain mutations
      const badPatch = await fetch(`${base}/api/tasks/${created.id}`, {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ log_path: "/etc/passwd" }),
      });
      expect(badPatch.status).toBe(400);
      const badPri = await fetch(`${base}/api/tasks/${created.id}`, {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ priority: "0\"><img src=x>" }),
      });
      expect(badPri.status).toBe(400);
      const csrfText = await fetch(`${base}/api/tasks`, {
        method: "POST", headers: { "content-type": "text/plain" },
        body: JSON.stringify({ repo: "o/r", title: "CSRF" }),
      });
      expect(csrfText.status).toBe(415);
      const csrfOrigin = await fetch(`${base}/api/tasks`, {
        method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: JSON.stringify({ repo: "o/r", title: "CSRF" }),
      });
      expect(csrfOrigin.status).toBe(403);

      // Reject symlink escaping logsDir
      const secretFile = join(dir, "secret.txt");
      writeFileSync(secretFile, "top-secret");
      symlinkSync(secretFile, join(logsDir, "evil.log"));
      expect(resolveSafeLogPath("evil", logsDir)).toBeNull();

      // Valid log inside logsDir streams via SSE
      writeFileSync(join(logsDir, `${created.id}.log`), "hello sse log\n");
      store.updateTask(created.id, { status: "running", step: "build" });

      const q = await (await fetch(`${base}/api/queue`)).json();
      expect(q.working.map((t: { id: string }) => t.id)).toEqual([created.id]);

      const sseRes = await fetch(`${base}/api/tasks/${created.id}/logs`);
      const reader = sseRes.body!.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      reader.cancel();
      expect(first).toContain("hello sse log");

      const cancelled = await (await fetch(`${base}/api/tasks/${created.id}/cancel`, { method: "POST" })).json();
      expect(cancelled.status).toBe("blocked");
      const continued = await (await fetch(`${base}/api/tasks/${created.id}/continue`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ notes: "Fix review findings" }),
      })).json();
      expect(continued.status).toBe("queued");
      expect(continued.step).toBe("resume");
      const markedDone = await (await fetch(`${base}/api/tasks/${created.id}/done`, { method: "POST" })).json();
      expect(markedDone.status).toBe("done");
      const retried = await (await fetch(`${base}/api/tasks/${created.id}/retry`, { method: "POST" })).json();
      expect(retried.status).toBe("queued");
    } finally {
      srv.stop(true);
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Worker deterministic lifecycle", () => {
  test("runs prepare -> build -> test -> review-diff check -> pr_open on a real local git repo, and fails closed on review error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-worker-"));
    const originRepo = join(dir, "origin.git");
    const seedRepo = join(dir, "seed");
    const run = (cmd: string[], cwd: string) => {
      const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed: ${r.stderr.toString()}`);
    };
    try {
      run(["git", "init", "--bare", "-b", "main", originRepo], dir);
      run(["git", "clone", originRepo, seedRepo], dir);
      run(["git", "config", "user.name", "Test"], seedRepo);
      run(["git", "config", "user.email", "test@example.com"], seedRepo);
      writeFileSync(join(seedRepo, ".codeflow.json"), JSON.stringify({ test_cmd: "bun test" }));
      writeFileSync(join(seedRepo, "math.ts"), "export const add = (a: number, b: number) => a + b;\n");
      writeFileSync(join(seedRepo, "math.test.ts"), "import { test, expect } from 'bun:test'; import { add } from './math'; test('add', () => expect(add(1, 2)).toBe(3));\n");
      run(["git", "add", "-A"], seedRepo);
      run(["git", "commit", "-m", "init"], seedRepo);
      run(["git", "push", "-u", "origin", "main"], seedRepo);

      const store = new SqliteTaskStore(join(dir, "queue.db"));
      const task = store.createTask({ repo: originRepo, title: "Add sub helper", prompt: "Add sub(a, b)" });
      const cfg = loadWorkerConfig({
        CODEFLOW_REPOS_DIR: join(dir, "repos"),
        CODEFLOW_WORKTREES_DIR: join(dir, "worktrees"),
        CODEFLOW_LOGS_DIR: join(dir, "logs"),
      });

      const fakeBuilder = `
        const fs = require("fs");
        fs.appendFileSync("math.ts", "export const sub = (a: number, b: number) => a - b;\\n");
        fs.appendFileSync("math.test.ts", "import { sub } from './math'; test('sub', () => expect(sub(5, 2)).toBe(3));\\n");
      `;
      const result = await runTask(store, task, cfg, { dryPublish: true, agentCmd: () => ["bun", "-e", fakeBuilder] });
      expect(result.status).toBe("pr_open");
      expect(result.branch).toBe(`task/${task.id}`);
      expect(result.notes).toContain("SKIPPED");
      expect(readFileSync(result.log_path!, "utf8")).toContain("PR OPEN");

      // Verify 3-level ancestor brief is passed via --spec AND leaf AC survives >16KB ancestor brief
      const epic = store.createTask({ repo: originRepo, title: "Math Epic", prompt: "Decision: pure functions only" });
      const comp = store.createTask({ repo: originRepo, title: "Ops Component", parent_id: epic.id, prompt: "Export from math.ts" });
      const leaf = store.createTask({ repo: originRepo, title: "Add mul", parent_id: comp.id, prompt: "AC: mul(2,3) === 6" });
      expect(getAncestors(store, leaf).map((a) => a.title)).toEqual(["Math Epic", "Ops Component"]);
      const bigSpec = buildSpecText(leaf, [{ ...epic, prompt: "X".repeat(20_000) }, comp], 15_500);
      expect(bigSpec).toContain("Export from math.ts");
      expect(bigSpec).toContain("AC: mul(2,3) === 6");
      expect(bigSpec).toContain("...[truncated]");
      expect(bigSpec.length).toBeLessThanOrEqual(16_000);
      // Uncapped builder spec preserves >16KB content without truncating
      expect(buildSpecText(leaf, [{ ...epic, prompt: "X".repeat(20_000) }]).length).toBeGreaterThan(20_000);

      const fakeReview = join(dir, "fake-review.ts");
      const capturedSpec = join(dir, "captured-spec.txt");
      writeFileSync(fakeReview, `
        import { readFileSync, writeFileSync } from "node:fs";
        const a = process.argv.slice(2);
        if (a.includes("--check-only")) { console.log(JSON.stringify({ status: "REQUIRED", riskyFiles: [], nonTestLines: 100 })); process.exit(0); }
        const si = a.indexOf("--spec");
        if (si === -1 || !a[si + 1]) { console.error("missing --spec"); process.exit(2); }
        writeFileSync(${JSON.stringify(capturedSpec)}, readFileSync(a[si + 1], "utf8"));
        console.log("VERDICT: PASS");
      `);
      const reviewed = await runTask(store, leaf, { ...cfg, reviewDiffPath: fakeReview }, { dryPublish: true, agentCmd: () => ["bun", "-e", fakeBuilder] });
      expect(reviewed.status).toBe("pr_open");
      const specBody = readFileSync(capturedSpec, "utf8");
      expect(specBody).toContain("Decision: pure functions only");
      expect(specBody).toContain("Export from math.ts");
      expect(specBody).toContain("AC: mul(2,3) === 6");

      // Salvage-on-timeout: if builder edits files then hangs past timeout, passing tests + forced review produce pr_open
      const taskTimeout = store.createTask({ repo: originRepo, title: "Salvage timed out build" });
      const slowBuilder = `${fakeBuilder}\nawait new Promise(() => {});`;
      const salvaged = await runTask(store, taskTimeout, { ...cfg, taskTimeoutMs: 400, reviewDiffPath: fakeReview }, { dryPublish: true, agentCmd: () => ["bun", "-e", slowBuilder] });
      expect(salvaged.status).toBe("pr_open");
      expect(salvaged.notes).toContain("salvaged after timeout");

      // Fail-closed review check: broken reviewDiffPath must mark task blocked, never pr_open
      const task2 = store.createTask({ repo: originRepo, title: "Fail closed review" });
      const badCfg = { ...cfg, reviewDiffPath: join(dir, "nonexistent-review.ts") };
      const blocked = await runTask(store, task2, badCfg, { dryPublish: true, agentCmd: () => ["bun", "-e", fakeBuilder] });
      expect(blocked.status).toBe("blocked");
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("validates repo slugs, disambiguates local paths, recovers interrupted tasks, and keeps PR bodies concise", () => {
    expect(sanitizeRepoDirName("richardmthompson/codeflow")).toBe("richardmthompson__codeflow");
    expect(() => sanitizeRepoDirName("../etc/passwd")).toThrow(/Invalid repo/);
    const d1 = mkdtempSync(join(tmpdir(), "cf-a-")), d2 = mkdtempSync(join(tmpdir(), "cf-b-"));
    try {
      mkdirSync(join(d1, "same")); mkdirSync(join(d2, "same"));
      expect(sanitizeRepoDirName(join(d1, "same"))).not.toBe(sanitizeRepoDirName(join(d2, "same")));
    } finally { rmSync(d1, { recursive: true, force: true }); rmSync(d2, { recursive: true, force: true }); }

    const store = new SqliteTaskStore(":memory:");
    const t = store.createTask({ repo: "o/r", title: "Running job" });
    store.updateTask(t.id, { status: "running", step: "build" });
    recoverInterrupted(store);
    expect(store.getTree()[0].status).toBe("failed");

    const body = buildPrBody({ task: t, testCmd: "bun test", testPassed: true, reviewStatus: "PASS (codex)" });
    expect(body.split(/\s+/).length).toBeLessThanOrEqual(300);

    // Claude stream-json formatting extracts tool_use, text, and final cost
    expect(formatClaudeStreamLine(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "src/app.ts" } }] } })).text).toBe("[claude] Edit: src/app.ts");
    const fin = formatClaudeStreamLine(JSON.stringify({ type: "result", num_turns: 12, total_cost_usd: 1.45 }));
    expect(fin.costUsd).toBe(1.45);
    expect(fin.text).toContain("$1.45");
    expect(formatClaudeStreamLine(JSON.stringify({ type: "result", is_error: true, subtype: "error_max_turns", errors: ["hit turn limit"] })).text).toContain("hit turn limit");
    store.close();
  });
});

describe("CLI helpers & repo invariants", () => {
  test("parses GitHub remotes, imports cf plan atomically with rollback on cycle, and returns fresh deps", () => {
    expect(parseRepoFromRemote("https://github.com/richardmthompson/codeflow.git")).toBe("richardmthompson/codeflow");
    expect(parseRepoFromRemote("git@github.com:richardmthompson/salesbot.git")).toBe("richardmthompson/salesbot");
    const store = new SqliteTaskStore(":memory:");
    const dir = mkdtempSync(join(tmpdir(), "cf-plan-"));
    try {
      writeFileSync(join(dir, "brief.md"), "Epic brief from file");
      // Unknown ref, malformed slices, and cyclic plan must ALL fail & roll back cleanly
      expect(() => resolvePlanFiles({ title: "Bad", slices: { title: "NotArr" } as never }, dir, "o/r")).toThrow(/array/);
      expect(() => importPlan(store, resolvePlanFiles({ title: "Bad", slices: [{ key: "a", title: "A", after: ["missing"] }] }, dir, "o/r"))).toThrow(/Unknown 'after'/);
      expect(() => importPlan(store, resolvePlanFiles({ title: "Cyclic", slices: [{ key: "a", title: "A", after: ["b"] }, { key: "b", title: "B", after: ["a"] }] }, dir, "o/r"))).toThrow(/cycle/i);
      expect(store.getTree().length).toBe(0);

      const nodes = importPlan(store, resolvePlanFiles({
        title: "Big Epic", brief_file: "brief.md",
        slices: [
          { key: "s1", title: "Slice 1", prompt: "AC 1" },
          { key: "s2", title: "Slice 2", prompt: "AC 2", after: ["s1"] },
        ],
      }, dir, "o/r"));
      expect(nodes[0].prompt).toBe("Epic brief from file");
      expect(nodes[0].children[1].blocked_by).toEqual([nodes[0].children[0].id]);
      expect(store.listReady().map((t) => t.title)).toEqual(["Slice 1"]);
      expect(formatStatus(buildQueueView(store))).toContain("READY (1)");
      expect(formatTree(nodes)).toContain("└─ ");
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps workflows/codeflow-gate.yml synced with .github and enforces all LOC budgets", () => {
    const root = join(import.meta.dir, "..");
    const gateYml = readFileSync(join(root, "workflows/codeflow-gate.yml"), "utf8");
    expect(gateYml).toBe(readFileSync(join(root, ".github/workflows/codeflow-gate.yml"), "utf8"));
    const budgets: [string, number][] = [
      ["bin/review-diff.ts", 250],
      ["workflows/codeflow-gate.yml", 165],
      ["runner/store.ts", 200],
      ["runner/worker.ts", 400],
      ["runner/ui.ts", 250],
      ["runner/cli.ts", 200],
    ];
    for (const [rel, max] of budgets) {
      const lines = readFileSync(join(root, rel), "utf8").trimEnd().split("\n").length;
      expect(lines).toBeLessThanOrEqual(max);
    }
    const baseRe = new RegExp(gateYml.match(/RISK_RE='([^']+)'/)![1]);
    const cfExtra = gateYml.match(/RISK_RE="\$\{RISK_RE\}\|([^"]+)"/)![1];
    const cfRe = new RegExp(`${baseRe.source}|${cfExtra}`);
    for (const p of [".github/workflows/codeflow-gate.yml", ".codeflow.json", "AGENTS.md", "STRATEGY.md", ".agents/rules/x.md", ".claude/rules"]) {
      expect(baseRe.test(p)).toBe(true);
    }
    for (const p of ["plugin/rules/coding-standards.md", "plugin/skills/review/SKILL.md", "bin/review-diff.ts", "runner/worker.ts", "workflows/codeflow-gate.yml"]) {
      expect(cfRe.test(p)).toBe(true);
    }
    expect(cfRe.test("src/app.ts")).toBe(false);
  });
});
