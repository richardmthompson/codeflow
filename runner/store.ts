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

/** 5-method TaskStore contract (enables Phase 5 swap to GitHub Sub-Issues or Beads). */
export interface TaskStore {
  listReady(): Task[];
  getTree(rootId?: string): TaskNode[];
  createTask(input: CreateTaskInput): Task;
  addDep(taskId: string, blockedById: string): void;
  updateTask(id: string, patch: TaskPatch): Task;
}

export function flattenTree(nodes: TaskNode[]): Task[] {
  const out: Task[] = [];
  const walk = (list: TaskNode[]) => { for (const { children, ...t } of list) { out.push(t); if (children.length) walk(children); } };
  walk(nodes);
  return out;
}
export const defaultDbPath = () => process.env.CODEFLOW_DB || join(homedir(), ".codeflow", "queue.db");

const VALID_STATUS = new Set<string>(TASK_STATUSES);
const PATCH_KEYS: (keyof TaskPatch)[] = [
  "status", "title", "prompt", "priority", "branch", "pr_url", "log_path", "step", "cost_usd", "duration_ms", "notes",
];
type RawRow = Omit<Task, "blocked_by">;

const SCHEMA = `PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, repo TEXT NOT NULL, title TEXT NOT NULL, prompt TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued', priority INTEGER NOT NULL DEFAULT 100,
  parent_id TEXT REFERENCES tasks(id) ON DELETE SET NULL, discovered_from TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  branch TEXT, pr_url TEXT, log_path TEXT, step TEXT, cost_usd REAL, duration_ms INTEGER, notes TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_deps (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  blocked_by_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, PRIMARY KEY (task_id, blocked_by_id)
);`;

const READY_SQL = `WITH RECURSIVE anc(leaf_id, node_id) AS (
  SELECT id, id FROM tasks UNION ALL
  SELECT a.leaf_id, p.parent_id FROM anc a JOIN tasks p ON p.id = a.node_id WHERE p.parent_id IS NOT NULL
)
SELECT t.* FROM tasks t WHERE t.status = 'queued'
  AND NOT EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = t.id)
  AND NOT EXISTS (SELECT 1 FROM anc a JOIN tasks n ON n.id = a.node_id WHERE a.leaf_id = t.id AND a.node_id != t.id AND n.status != 'queued')
  AND NOT EXISTS (SELECT 1 FROM anc a JOIN task_deps d ON d.task_id = a.node_id JOIN tasks b ON b.id = d.blocked_by_id WHERE a.leaf_id = t.id AND b.status != 'done')
ORDER BY t.priority ASC, t.created_at ASC`;

const COMPLETABLE_SQL = `SELECT p.id FROM tasks p WHERE p.status = 'queued'
  AND EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = p.id AND c.status != 'done')
  AND NOT EXISTS (SELECT 1 FROM task_deps d JOIN tasks b ON b.id = d.blocked_by_id WHERE d.task_id = p.id AND b.status != 'done')`;

const parsePriority = (p: unknown) => {
  if (typeof p !== "number" || !Number.isFinite(p)) throw new Error("Invalid priority");
  return Math.trunc(p);
};

export class SqliteTaskStore implements TaskStore {
  private db: Database;

  constructor(dbPath = defaultDbPath()) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath, { create: true });
    this.db.exec(SCHEMA);
  }
  close() { this.db.close(); }
  withTx<T>(fn: () => T): T { return this.db.transaction(fn)(); }

  private depMap(): Map<string, string[]> {
    const map = new Map<string, string[]>();
    for (const r of this.db.query<{ task_id: string; blocked_by_id: string }, []>("SELECT task_id, blocked_by_id FROM task_deps").all()) (map.get(r.task_id) ?? map.set(r.task_id, []).get(r.task_id)!).push(r.blocked_by_id);
    return map;
  }

  private hydrate(row: RawRow, deps?: Map<string, string[]>): Task {
    const blocked_by = deps ? (deps.get(row.id) ?? [])
      : this.db.query<{ blocked_by_id: string }, [string]>("SELECT blocked_by_id FROM task_deps WHERE task_id = ?").all(row.id).map((r) => r.blocked_by_id);
    return { ...row, blocked_by };
  }

  listReady(): Task[] { const deps = this.depMap(); return this.db.query<RawRow, []>(READY_SQL).all().map((r) => this.hydrate(r, deps)); }

  getTree(rootId?: string): TaskNode[] {
    const deps = this.depMap(), nodes = new Map<string, TaskNode>(), roots: TaskNode[] = [];
    for (const r of this.db.query<RawRow, []>("SELECT * FROM tasks ORDER BY priority ASC, created_at ASC").all()) nodes.set(r.id, { ...this.hydrate(r, deps), children: [] });
    for (const n of nodes.values()) (n.parent_id && nodes.has(n.parent_id) ? nodes.get(n.parent_id)!.children : roots).push(n);
    return rootId ? (nodes.has(rootId) ? [nodes.get(rootId)!] : []) : roots;
  }

  createTask(input: CreateTaskInput): Task {
    const repo = input.repo.trim(), title = input.title.trim();
    if (!repo || /[\0\r\n]/.test(repo)) throw new Error("Invalid repo");
    if (!title) throw new Error("Task title is required");
    const priority = input.priority !== undefined ? parsePriority(input.priority) : 100;
    const id = `cf-${randomBytes(3).toString("hex")}`, now = new Date().toISOString();
    this.db.transaction(() => {
      if (input.parent_id) {
        const p = this.db.query<{ status: string }, [string]>("SELECT status FROM tasks WHERE id = ?").get(input.parent_id);
        if (!p) throw new Error(`Parent task not found: ${input.parent_id}`);
        if (p.status !== "queued" && p.status !== "done") throw new Error(`Cannot subdivide ${p.status} task: ${input.parent_id}`);
      }
      if (input.discovered_from && !this.exists(input.discovered_from)) throw new Error(`discovered_from task not found: ${input.discovered_from}`);
      this.db.query(
        "INSERT INTO tasks (id, repo, title, prompt, status, priority, parent_id, discovered_from, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)",
      ).run(id, repo, title, input.prompt ?? "", priority, input.parent_id ?? null, input.discovered_from ?? null, now, now);
      if (input.parent_id) this.reopenAncestors(input.parent_id);
      for (const b of input.blocked_by ?? []) this.addDep(id, b);
      for (const t of input.blocks ?? []) this.addDep(t, id);
    })();
    return this.getByIdOrThrow(id);
  }

  addDep(taskId: string, blockedById: string): void {
    if (taskId === blockedById) throw new Error("Task cannot depend on itself");
    if (!this.exists(taskId)) throw new Error(`Task not found: ${taskId}`);
    if (!this.exists(blockedById)) throw new Error(`Blocker task not found: ${blockedById}`);
    const children = new Map<string, string[]>(), graph = new Map<string, string[]>();
    const addEdge = (u: string, v: string) => (graph.get(u) ?? graph.set(u, []).get(u)!).push(v);
    for (const r of this.db.query<{ id: string; parent_id: string }, []>("SELECT id, parent_id FROM tasks WHERE parent_id IS NOT NULL").all()) {
      (children.get(r.parent_id) ?? children.set(r.parent_id, []).get(r.parent_id)!).push(r.id);
      addEdge(r.parent_id, r.id);
    }
    const desc = (root: string) => {
      const seen = new Set<string>([root]), st = [root];
      while (st.length) for (const c of children.get(st.pop()!) ?? []) if (!seen.has(c)) { seen.add(c); st.push(c); }
      return seen;
    };
    for (const [t, bs] of this.depMap()) for (const d of desc(t)) for (const b of bs) addEdge(d, b);
    const targets = desc(taskId), visited = new Set<string>(), queue = [blockedById];
    while (queue.length) {
      const cur = queue.shift()!;
      if (targets.has(cur)) throw new Error(`Dependency cycle detected: ${taskId} <-> ${blockedById}`);
      if (!visited.has(cur)) { visited.add(cur); for (const next of graph.get(cur) ?? []) queue.push(next); }
    }
    this.db.query("INSERT OR IGNORE INTO task_deps (task_id, blocked_by_id) VALUES (?, ?)").run(taskId, blockedById);
  }

  updateTask(id: string, patch: TaskPatch): Task {
    if (patch.status !== undefined && !VALID_STATUS.has(patch.status)) throw new Error(`Invalid status: ${patch.status}`);
    if (patch.priority !== undefined) parsePriority(patch.priority);
    this.db.transaction(() => {
      const existing = this.getByIdOrThrow(id);
      const sets = ["updated_at = ?"], vals: (string | number | null)[] = [new Date().toISOString()];
      for (const k of PATCH_KEYS) if (patch[k] !== undefined) { sets.push(`${k} = ?`); vals.push(k === "priority" ? Math.trunc(patch.priority!) : (patch[k] as string | number | null)); }
      vals.push(id);
      this.db.query(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
      if (patch.status && patch.status !== "done" && existing.parent_id) this.reopenAncestors(existing.parent_id);
      if (patch.status === "done") this.sweepCompletableParents();
    })();
    return this.getByIdOrThrow(id);
  }

  private reopenAncestors(parentId: string) {
    for (let cur: string | null = parentId; cur;) {
      const r = this.db.query<{ parent_id: string | null; status: string }, [string]>("SELECT parent_id, status FROM tasks WHERE id = ?").get(cur);
      if (!r) break;
      if (r.status === "done") this.db.query("UPDATE tasks SET status = 'queued', notes = NULL, updated_at = ? WHERE id = ?").run(new Date().toISOString(), cur);
      cur = r.parent_id;
    }
  }

  private sweepCompletableParents() {
    for (let ready = this.db.query<{ id: string }, []>(COMPLETABLE_SQL).all(); ready.length; ready = this.db.query<{ id: string }, []>(COMPLETABLE_SQL).all()) {
      const now = new Date().toISOString();
      for (const { id } of ready) this.db.query("UPDATE tasks SET status = 'done', notes = 'All child tasks completed', updated_at = ? WHERE id = ?").run(now, id);
    }
  }

  private exists(id: string) { return Boolean(this.db.query<{ id: string }, [string]>("SELECT id FROM tasks WHERE id = ?").get(id)); }
  private getByIdOrThrow(id: string): Task {
    const row = this.db.query<RawRow, [string]>("SELECT * FROM tasks WHERE id = ?").get(id);
    if (!row) throw new Error(`Task not found: ${id}`);
    return this.hydrate(row);
  }
}
