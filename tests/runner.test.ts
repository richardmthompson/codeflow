import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteTaskStore } from "../runner/store.ts";
import { buildQueueView, createUiServer } from "../runner/ui.ts";
import { buildPrBody, loadWorkerConfig, recoverInterrupted, runTask, sanitizeRepoDirName } from "../runner/worker.ts";
import { formatStatus, formatTree, parseRepoFromRemote } from "../runner/cli.ts";

describe("SqliteTaskStore", () => {
  test("enforces leaf readiness, dependency unblocking, cycle rejection, and parent auto-close", () => {
    const store = new SqliteTaskStore(":memory:");
    const epic = store.createTask({ repo: "o/r", title: "Epic feature" });
    const c1 = store.createTask({ repo: "o/r", title: "Slice 1", parent_id: epic.id, priority: 20 });
    const c2 = store.createTask({ repo: "o/r", title: "Slice 2", parent_id: epic.id, blocked_by: [c1.id], priority: 10 });
    const followUp = store.createTask({ repo: "o/r", title: "Follow up", blocked_by: [epic.id] });

    // Only unblocked leaf c1 is ready (epic has children, c2 waits on c1, followUp waits on epic)
    expect(store.listReady().map((t) => t.id)).toEqual([c1.id]);

    // Cycle detection: self, direct, transitive
    expect(() => store.addDep(c1.id, c1.id)).toThrow(/itself/);
    expect(() => store.addDep(c1.id, c2.id)).toThrow(/cycle/i);
    const c3 = store.createTask({ repo: "o/r", title: "Slice 3", blocked_by: [c2.id] });
    expect(() => store.addDep(c1.id, c3.id)).toThrow(/cycle/i);

    // Completing c1 unblocks c2
    store.updateTask(c1.id, { status: "done" });
    expect(store.listReady().map((t) => t.id)).toEqual([c2.id]);

    // Completing c2 auto-completes epic and unblocks both followUp and c3
    store.updateTask(c2.id, { status: "done" });
    const readyIds = store.listReady().map((t) => t.id).sort();
    expect(readyIds).toEqual([c3.id, followUp.id].sort());
    expect(store.getTree(epic.id)[0].status).toBe("done");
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
  test("serves Whose Turn grouping, task mutations, HTML, and SSE log stream", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-ui-"));
    const store = new SqliteTaskStore(join(dir, "q.db"));
    const srv = createUiServer(store, { host: "127.0.0.1", port: 0 });
    const base = `http://127.0.0.1:${srv.port}`;
    try {
      const htmlRes = await fetch(`${base}/`);
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toContain("NEEDS YOU");

      const created = await (await fetch(`${base}/api/tasks`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ repo: "richardmthompson/codeflow", title: "Ship UI", prompt: "Build queue" }),
      })).json();
      expect(created.id).toMatch(/^cf-/);

      const logFile = join(dir, "task.log");
      writeFileSync(logFile, "hello sse log\n");
      store.updateTask(created.id, { status: "running", step: "build", log_path: logFile });

      const q = await (await fetch(`${base}/api/queue`)).json();
      expect(q.working.map((t: { id: string }) => t.id)).toEqual([created.id]);

      // Verify SSE streams log chunk
      const sseRes = await fetch(`${base}/api/tasks/${created.id}/logs`);
      const reader = sseRes.body!.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      reader.cancel();
      expect(first).toContain("hello sse log");

      // Cancel then retry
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
  test("runs prepare -> build -> test -> review-diff check -> pr_open on a real local git repo", async () => {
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

      // Fake builder script that edits math.ts & math.test.ts in the worktree
      const fakeBuilder = `
        const fs = require("fs");
        fs.appendFileSync("math.ts", "export const sub = (a: number, b: number) => a - b;\\n");
        fs.appendFileSync("math.test.ts", "import { sub } from './math'; test('sub', () => expect(sub(5, 2)).toBe(3));\\n");
      `;
      const result = await runTask(store, task, cfg, {
        dryPublish: true,
        agentCmd: () => ["bun", "-e", fakeBuilder],
      });
      expect(result.status).toBe("pr_open");
      expect(result.branch).toBe(`task/${task.id}`);
      expect(result.notes).toContain("SKIPPED");
      expect(readFileSync(result.log_path!, "utf8")).toContain("PR OPEN");
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("validates repo slugs, recovers interrupted tasks, and keeps PR bodies concise", () => {
    expect(sanitizeRepoDirName("richardmthompson/codeflow")).toBe("richardmthompson__codeflow");
    expect(() => sanitizeRepoDirName("../etc/passwd")).toThrow(/Invalid repo/);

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
