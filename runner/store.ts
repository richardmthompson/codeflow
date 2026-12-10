import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const TASK_STATUSES = ["queued", "running", "reviewing", "pr_open", "blocked", "done", "failed"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export interface Task {
  id: string; repo: string; title: string; prompt: string; status: TaskStatus; priority: number;
  parent_id: string | null; discovered_from: string | null; branch: string | null; pr_url: string | null;
  log_path: string | null; step: string | null; cost_usd: number | null; duration_ms: number | null;
  notes: string | null; created_at: string; updated_at: string; blocked_by: string[];
}
export interface TaskNode extends Task { children: TaskNode[]; }
export interface CreateTaskInput {
  repo: string; title: string; prompt?: string; parent_id?: string | null;
  blocks?: string[]; blocked_by?: string[]; discovered_from?: string | null; priority?: number;
}
export type TaskPatch = Partial<Pick<
  Task, "status" | "title" | "prompt" | "priority" | "branch" | "pr_url" | "log_path" | "step" | "cost_usd" | "duration_ms" | "notes"
>>;

/** 5-method TaskStore contract (allows Phase 5 swap to GitHub Sub-Issues or Beads). */
export interface TaskStore {
  listReady(): Task[];
  getTree(rootId?: string): TaskNode[];
  createTask(input: CreateTaskInput): Task;
  addDep(taskId: string, blockedById: string): void;
  updateTask(id: string, patch: TaskPatch): Task;
}

export function flattenTree(nodes: TaskNode[]): Task[] {
  const out: Task[] = [];
  const walk = (list: TaskNode[]) => {
    for (const { children, ...task } of list) {
      out.push(task);
      if (children.length) walk(children);
    }
  };
  walk(nodes);
  return out;
}

export const defaultDbPath = () => process.env.CODEFLOW_DB || join(homedir(), ".codeflow", "queue.db");

const VALID_STATUS = new Set<string>(TASK_STATUSES);
const PATCH_KEYS: (keyof TaskPatch)[] = [
  "status", "title", "prompt", "priority", "branch", "pr_url", "log_path", "step", "cost_usd", "duration_ms", "notes",
];
type RawTaskRow = Omit<Task, "blocked_by">;

const SCHEMA = `
PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, repo TEXT NOT NULL, title TEXT NOT NULL, prompt TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued', priority INTEGER NOT NULL DEFAULT 100,
  parent_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  discovered_from TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  branch TEXT, pr_url TEXT, log_path TEXT, step TEXT, cost_usd REAL, duration_ms INTEGER, notes TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_deps (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  blocked_by_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, blocked_by_id)
);`;

export class SqliteTaskStore implements TaskStore {
  private db: Database;

  constructor(dbPath = defaultDbPath()) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath, { create: true });
    this.db.exec(SCHEMA);
  }

  close() { this.db.close(); }

  private depMap(): Map<string, string[]> {
    const map = new Map<string, string[]>();
    for (const r of this.db.query<{ task_id: string; blocked_by_id: string }, []>("SELECT task_id, blocked_by_id FROM task_deps").all()) {
      (map.get(r.task_id) ?? map.set(r.task_id, []).get(r.task_id)!).push(r.blocked_by_id);
    }
    return map;
  }

  private hydrate(row: RawTaskRow, deps?: Map<string, string[]>): Task {
    const blocked_by = deps
      ? (deps.get(row.id) ?? [])
      : this.db.query<{ blocked_by_id: string }, [string]>("SELECT blocked_by_id FROM task_deps WHERE task_id = ?").all(row.id).map((r) => r.blocked_by_id);
    return { ...row, blocked_by };
  }

  listReady(): Task[] {
    const rows = this.db.query<RawTaskRow, []>(`
      SELECT t.* FROM tasks t
      WHERE t.status = 'queued'
        AND NOT EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = t.id)
        AND NOT EXISTS (
          SELECT 1 FROM task_deps d JOIN tasks b ON b.id = d.blocked_by_id
          WHERE d.task_id = t.id AND b.status != 'done'
        )
      ORDER BY t.priority ASC, t.created_at ASC
    `).all();
    const deps = this.depMap();
    return rows.map((r) => this.hydrate(r, deps));
  }

  getTree(rootId?: string): TaskNode[] {
    const rows = this.db.query<RawTaskRow, []>("SELECT * FROM tasks ORDER BY priority ASC, created_at ASC").all();
    const deps = this.depMap();
    const nodes = new Map<string, TaskNode>();
    for (const r of rows) nodes.set(r.id, { ...this.hydrate(r, deps), children: [] });
    const roots: TaskNode[] = [];
    for (const n of nodes.values()) {
      if (n.parent_id && nodes.has(n.parent_id)) nodes.get(n.parent_id)!.children.push(n);
      else roots.push(n);
    }
    return rootId ? (nodes.has(rootId) ? [nodes.get(rootId)!] : []) : roots;
  }

  createTask(input: CreateTaskInput): Task {
    const repo = input.repo.trim(), title = input.title.trim();
    if (!repo || /[\0\r\n]/.test(repo)) throw new Error("Invalid repo");
    if (!title) throw new Error("Task title is required");
    if (input.parent_id && !this.exists(input.parent_id)) throw new Error(`Parent task not found: ${input.parent_id}`);
    if (input.discovered_from && !this.exists(input.discovered_from)) throw new Error(`discovered_from task not found: ${input.discovered_from}`);
    const id = `cf-${randomBytes(3).toString("hex")}`;
    const now = new Date().toISOString();
    const priority = Number.isFinite(input.priority) ? Math.trunc(input.priority!) : 100;
    this.db.query(
      "INSERT INTO tasks (id, repo, title, prompt, status, priority, parent_id, discovered_from, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)",
    ).run(id, repo, title, input.prompt ?? "", priority, input.parent_id ?? null, input.discovered_from ?? null, now, now);
    for (const blocker of input.blocked_by ?? []) this.addDep(id, blocker);
    for (const target of input.blocks ?? []) this.addDep(target, id);
    return this.getByIdOrThrow(id);
  }

  addDep(taskId: string, blockedById: string): void {
    if (taskId === blockedById) throw new Error("Task cannot depend on itself");
    if (!this.exists(taskId)) throw new Error(`Task not found: ${taskId}`);
    if (!this.exists(blockedById)) throw new Error(`Blocker task not found: ${blockedById}`);
    const deps = this.depMap(), visited = new Set<string>(), queue = [blockedById];
    while (queue.length) {
      const cur = queue.shift()!;
      if (cur === taskId) throw new Error(`Dependency cycle detected: ${taskId} <-> ${blockedById}`);
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const next of deps.get(cur) ?? []) queue.push(next);
    }
    this.db.query("INSERT OR IGNORE INTO task_deps (task_id, blocked_by_id) VALUES (?, ?)").run(taskId, blockedById);
  }

  updateTask(id: string, patch: TaskPatch): Task {
    const existing = this.getByIdOrThrow(id);
    if (patch.status !== undefined && !VALID_STATUS.has(patch.status)) throw new Error(`Invalid status: ${patch.status}`);
    const sets: string[] = ["updated_at = ?"];
    const vals: (string | number | null)[] = [new Date().toISOString()];
    for (const k of PATCH_KEYS) {
      if (patch[k] !== undefined) { sets.push(`${k} = ?`); vals.push(patch[k] as string | number | null); }
    }
    vals.push(id);
    this.db.query(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
    if (patch.status === "done" && existing.parent_id) this.maybeCompleteParent(existing.parent_id);
    return this.getByIdOrThrow(id);
  }

  private maybeCompleteParent(parentId: string) {
    const parent = this.db.query<RawTaskRow, [string]>("SELECT * FROM tasks WHERE id = ?").get(parentId);
    if (!parent || parent.status !== "queued") return;
    const open = this.db.query<{ cnt: number }, [string]>("SELECT COUNT(*) AS cnt FROM tasks WHERE parent_id = ? AND status != 'done'").get(parentId);
    if (open && open.cnt === 0) this.updateTask(parentId, { status: "done", notes: "All child tasks completed" });
  }

  private exists(id: string): boolean {
    return Boolean(this.db.query<{ id: string }, [string]>("SELECT id FROM tasks WHERE id = ?").get(id));
  }

  private getByIdOrThrow(id: string): Task {
    const row = this.db.query<RawTaskRow, [string]>("SELECT * FROM tasks WHERE id = ?").get(id);
    if (!row) throw new Error(`Task not found: ${id}`);
    return this.hydrate(row);
  }
}
