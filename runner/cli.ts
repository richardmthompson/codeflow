#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { flattenTree, SqliteTaskStore, type CreateTaskInput, type Task, type TaskNode } from "./store.ts";
import { buildQueueView, importPlan, type PlanNode, type QueueView } from "./ui.ts";

const API_URL = () => (process.env.CODEFLOW_API_URL || "http://100.111.237.75:8780").replace(/\/$/, "");

export function parseRepoFromRemote(remoteUrl: string): string | null {
  const m = remoteUrl.trim().match(/github\.com[:/]([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?$/);
  return m ? m[1] : null;
}

function detectCurrentRepo(): string | null {
  const r = Bun.spawnSync(["git", "remote", "get-url", "origin"], { stdout: "pipe", stderr: "pipe" });
  return r.exitCode === 0 ? parseRepoFromRemote(r.stdout.toString()) : null;
}

const readText = (path: string) => (path === "-" ? readFileSync(0, "utf8") : readFileSync(path, "utf8"));

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_URL()}${path}`, { headers: { "content-type": "application/json" }, ...init });
  const data = await res.json();
  if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
  return data as T;
}

export function formatStatus(q: QueueView): string {
  const fmt = (t: Task) => {
    const bits = [t.id, `[${t.status}${t.step ? `:${t.step}` : ""}]`, t.repo, `— ${t.title}`];
    if (t.blocked_by.length) bits.push(`(waits: ${t.blocked_by.join(",")})`);
    if (t.pr_url) bits.push(`-> ${t.pr_url}`);
    else if (t.notes) bits.push(`(${t.notes})`);
    return `  ${bits.join(" ")}`;
  };
  const sections: [string, Task[]][] = [
    ["NEEDS YOU", q.needs_you], ["WORKING", q.working], ["READY", q.ready],
    ["BLOCKED", q.blocked], ["DONE (recent)", q.done.slice(0, 10)],
  ];
  return sections.map(([n, l]) => `${n} (${l.length})\n${l.length ? l.map(fmt).join("\n") : "  (none)"}`).join("\n\n");
}

export function formatTree(nodes: TaskNode[], prefix = ""): string {
  const lines: string[] = [];
  nodes.forEach((n, idx) => {
    const last = idx === nodes.length - 1, branch = prefix ? (last ? "└─ " : "├─ ") : "";
    const extra = [n.blocked_by.length ? `waits:${n.blocked_by.join(",")}` : "", n.pr_url || ""].filter(Boolean).join(" | ");
    lines.push(`${prefix}${branch}${n.id} [${n.status}] ${n.repo} — ${n.title}${extra ? ` (${extra})` : ""}`);
    if (n.children.length) lines.push(formatTree(n.children, prefix + (prefix ? (last ? "   " : "│  ") : "  ")));
  });
  return lines.join("\n");
}

export interface PlanInput extends PlanNode { brief?: string; brief_file?: string; slices?: PlanInput[]; }

/** Resolves brief/brief_file locally on the client before atomic submission to POST /api/plan. */
export function resolvePlanFiles(plan: PlanInput, baseDir: string, fallbackRepo = ""): PlanNode {
  const walk = (s: PlanInput, isRoot: boolean): PlanNode => {
    if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error("Invalid plan node");
    if (s.slices !== undefined && !Array.isArray(s.slices)) throw new Error("'slices' must be an array");
    if (s.after !== undefined && (!Array.isArray(s.after) || s.after.some((x) => typeof x !== "string"))) throw new Error("'after' must be an array of strings");
    const prompt = s.brief_file ? readFileSync(resolve(baseDir, s.brief_file), "utf8") : (s.brief ?? s.prompt ?? "");
    return {
      ...(isRoot ? { repo: (s.repo || fallbackRepo || "").trim() } : {}),
      ...(s.key ? { key: s.key } : {}),
      title: s.title, prompt,
      ...(s.priority !== undefined ? { priority: s.priority } : {}),
      ...(s.after ? { after: s.after } : {}),
      ...(s.slices ? { slices: s.slices.map((c) => walk(c, false)) } : {}),
    };
  };
  return walk(plan, true);
}

function parseFlags(argv: string[]) {
  const pos: string[] = [], flags: Record<string, string | boolean> = {};
  const bools = new Set(["--json", "--chain", "--local", "--help", "-h"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") flags.help = true;
    else if (bools.has(a)) flags[a.slice(2)] = true;
    else if (a.startsWith("--") && i + 1 < argv.length) flags[a.slice(2)] = argv[++i];
    else pos.push(a);
  }
  return { pos, flags };
}

function usage() {
  console.log([
    "Usage: cf <command> [args] [--json] [--local]",
    "  cf status                                                Torch-style 'Whose turn?' queue dump",
    "  cf ready | cf tree [root-id]                             Ready leaves or hierarchical task tree",
    "  cf add <title> [--repo o/r] [--prompt text] [--file md] [--parent id] [--after id] [--priority n]",
    "  cf plan <plan.json | -> [--repo o/r]                     Atomically create epic + nested slices + deps",
    "  cf split <parent-id> <title1> <title2>... [--chain]",
    "  cf dep <task-id> <blocked-by-id> | cf retry <id> | cf cancel <id>",
  ].join("\n"));
}

async function main() {
  const { pos, flags } = parseFlags(process.argv.slice(2));
  const cmd = pos[0];
  if (!cmd || flags.help) { usage(); process.exit(0); }
  const localStore = (flags.local || process.env.CODEFLOW_LOCAL === "1") ? new SqliteTaskStore() : null;
  const createTask = async (input: CreateTaskInput) =>
    localStore ? localStore.createTask(input) : api<Task>("/api/tasks", { method: "POST", body: JSON.stringify(input) });

  try {
    if (cmd === "status") {
      const q = localStore ? buildQueueView(localStore) : await api<QueueView>("/api/queue");
      console.log(flags.json ? JSON.stringify(q, null, 2) : formatStatus(q));
    } else if (cmd === "ready") {
      const list = localStore ? localStore.listReady() : await api<Task[]>("/api/ready");
      console.log(flags.json ? JSON.stringify(list, null, 2) : (list.length ? list.map((t) => `${t.id}\t${t.priority}\t${t.repo}\t${t.title}`).join("\n") : "(no ready tasks)"));
    } else if (cmd === "tree") {
      const root = pos[1];
      const nodes = localStore ? localStore.getTree(root) : await api<TaskNode[]>(`/api/tree${root ? `?root=${encodeURIComponent(root)}` : ""}`);
      console.log(flags.json ? JSON.stringify(nodes, null, 2) : (nodes.length ? formatTree(nodes) : "(empty tree)"));
    } else if (cmd === "add") {
      const title = pos.slice(1).join(" ").trim();
      const repo = (flags.repo ? String(flags.repo) : detectCurrentRepo()) || "";
      if (!title) throw new Error("Usage: cf add <title> [--repo owner/repo]");
      if (!repo) throw new Error("Could not infer repo from git remote; pass --repo owner/name");
      const prompt = [flags.prompt ? String(flags.prompt) : "", flags.file ? readText(String(flags.file)).trim() : ""].filter(Boolean).join("\n\n");
      const task = await createTask({
        repo, title, prompt,
        parent_id: flags.parent ? String(flags.parent) : null,
        blocked_by: flags.after ? String(flags.after).split(",").map((s) => s.trim()).filter(Boolean) : [],
        priority: flags.priority !== undefined ? Number(flags.priority) : undefined,
      });
      console.log(flags.json ? JSON.stringify(task, null, 2) : `Created ${task.id} (${task.repo}): ${task.title}`);
    } else if (cmd === "plan") {
      const file = pos[1];
      if (!file) throw new Error("Usage: cf plan <plan.json | -> [--repo owner/repo]");
      const raw = JSON.parse(readText(file)) as PlanInput;
      const baseDir = file === "-" ? process.cwd() : dirname(resolve(file));
      const resolved = resolvePlanFiles(raw, baseDir, (flags.repo ? String(flags.repo) : detectCurrentRepo()) || "");
      const nodes = localStore ? importPlan(localStore, resolved) : await api<TaskNode[]>("/api/plan", { method: "POST", body: JSON.stringify(resolved) });
      console.log(flags.json ? JSON.stringify(flattenTree(nodes), null, 2) : formatTree(nodes));
    } else if (cmd === "split") {
      const [parentId, ...titles] = pos.slice(1);
      if (!parentId || !titles.length) throw new Error("Usage: cf split <parent-id> <child1> <child2>... [--chain]");
      const tree = localStore ? localStore.getTree(parentId) : await api<TaskNode[]>(`/api/tree?root=${encodeURIComponent(parentId)}`);
      const parent = flattenTree(tree).find((t) => t.id === parentId);
      if (!parent) throw new Error(`Parent task not found: ${parentId}`);
      const created: Task[] = [];
      let prevId: string | undefined;
      for (const title of titles) {
        const t = await createTask({ repo: parent.repo, title, parent_id: parentId, blocked_by: flags.chain && prevId ? [prevId] : [] });
        created.push(t); prevId = t.id;
      }
      console.log(flags.json ? JSON.stringify(created, null, 2) : created.map((t) => `Created ${t.id} under ${parentId}: ${t.title}`).join("\n"));
    } else if (cmd === "dep") {
      const [, taskId, blockerId] = pos;
      if (!taskId || !blockerId) throw new Error("Usage: cf dep <task-id> <blocked-by-id>");
      if (localStore) localStore.addDep(taskId, blockerId);
      else await api(`/api/tasks/${encodeURIComponent(taskId)}/dep`, { method: "POST", body: JSON.stringify({ blocked_by: blockerId }) });
      console.log(`${taskId} now waits on ${blockerId}`);
    } else if (cmd === "retry" || cmd === "cancel") {
      const id = pos[1];
      if (!id) throw new Error(`Usage: cf ${cmd} <task-id>`);
      const t = localStore
        ? localStore.updateTask(id, cmd === "retry" ? { status: "queued", step: null, notes: null } : { status: "blocked", step: null, notes: "Cancelled by user" })
        : await api<Task>(`/api/tasks/${encodeURIComponent(id)}/${cmd}`, { method: "POST" });
      console.log(flags.json ? JSON.stringify(t, null, 2) : `${t.id} -> ${t.status}`);
    } else throw new Error(`Unknown command: ${cmd}`);
  } finally { localStore?.close(); }
}

if (import.meta.main) main().catch((err) => { console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`); process.exit(1); });
