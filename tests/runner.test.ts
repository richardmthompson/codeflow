import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteTaskStore } from "../runner/store.ts";
import { buildQueueView, createUiServer, resolveSafeLogPath } from "../runner/ui.ts";
import { buildPrBody, loadWorkerConfig, recoverInterrupted, runTask, sanitizeRepoDirName } from "../runner/worker.ts";
import { formatStatus, formatTree, parseRepoFromRemote } from "../runner/cli.ts";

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
    store.close();
  });
});

describe("CLI helpers & repo invariants", () => {
  test("parses GitHub remotes and formats Torch-style status and tree", () => {
    expect(parseRepoFromRemote("https://github.com/richardmthompson/codeflow.git")).toBe("richardmthompson/codeflow");
    expect(parseRepoFromRemote("git@github.com:richardmthompson/salesbot.git")).toBe("richardmthompson/salesbot");
    const store = new SqliteTaskStore(":memory:");
    const p = store.createTask({ repo: "o/r", title: "Parent" });
    store.createTask({ repo: "o/r", title: "Child", parent_id: p.id });
    expect(formatStatus(buildQueueView(store))).toContain("READY (1)");
    expect(formatTree(store.getTree())).toContain("└─ ");
    store.close();
  });

  test("keeps workflows/codeflow-gate.yml synced with .github and enforces all LOC budgets", () => {
    const root = join(import.meta.dir, "..");
    expect(readFileSync(join(root, "workflows/codeflow-gate.yml"), "utf8"))
      .toBe(readFileSync(join(root, ".github/workflows/codeflow-gate.yml"), "utf8"));
    const budgets: [string, number][] = [
      ["bin/review-diff.ts", 250],
      ["workflows/codeflow-gate.yml", 80],
      ["runner/store.ts", 200],
      ["runner/worker.ts", 400],
      ["runner/ui.ts", 250],
      ["runner/cli.ts", 200],
    ];
    for (const [rel, max] of budgets) {
      const lines = readFileSync(join(root, rel), "utf8").trimEnd().split("\n").length;
      expect(lines).toBeLessThanOrEqual(max);
    }
  });
});
