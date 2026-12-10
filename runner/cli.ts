#!/usr/bin/env bun
import { flattenTree, SqliteTaskStore, type Task, type TaskNode } from "./store.ts";
import { buildQueueView, type QueueView } from "./ui.ts";

const API_URL = () => (process.env.CODEFLOW_API_URL || "http://100.111.237.75:8780").replace(/\/$/, "");

export function parseRepoFromRemote(remoteUrl: string): string | null {
  const m = remoteUrl.trim().match(/github\.com[:/]([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?$/);
  return m ? m[1] : null;
}

function detectCurrentRepo(): string | null {
  const r = Bun.spawnSync(["git", "remote", "get-url", "origin"], { stdout: "pipe", stderr: "pipe" });
  return r.exitCode === 0 ? parseRepoFromRemote(r.stdout.toString()) : null;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_URL()}${path}`, { headers: { "content-type": "application/json" }, ...init });
  const data = await res.json();
  if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
  return data as T;
}

export function formatStatus(q: QueueView): string {
  const fmt = (t: Task) => {
    const bits = [`${t.id}`, `[${t.status}${t.step ? `:${t.step}` : ""}]`, `${t.repo}`, `— ${t.title}`];
    if (t.blocked_by.length) bits.push(`(waits: ${t.blocked_by.join(",")})`);
    if (t.pr_url) bits.push(`-> ${t.pr_url}`);
    else if (t.notes) bits.push(`(${t.notes})`);
    return `  ${bits.join(" ")}`;
  };
  const sections: [string, Task[]][] = [
    ["NEEDS YOU", q.needs_you],
    ["WORKING", q.working],
    ["READY", q.ready],
    ["BLOCKED", q.blocked],
    ["DONE (recent)", q.done.slice(0, 10)],
  ];
  return sections
    .map(([name, list]) => `${name} (${list.length})\n${list.length ? list.map(fmt).join("\n") : "  (none)"}`)
    .join("\n\n");
}

export function formatTree(nodes: TaskNode[], prefix = ""): string {
  const lines: string[] = [];
  nodes.forEach((n, idx) => {
    const last = idx === nodes.length - 1;
    const branch = prefix ? (last ? "└─ " : "├─ ") : "";
    const extra = [
      n.blocked_by.length ? `waits:${n.blocked_by.join(",")}` : "",
      n.pr_url ? n.pr_url : "",
    ].filter(Boolean).join(" | ");
    lines.push(`${prefix}${branch}${n.id} [${n.status}] ${n.repo} — ${n.title}${extra ? ` (${extra})` : ""}`);
    if (n.children.length) lines.push(formatTree(n.children, prefix + (prefix ? (last ? "   " : "│  ") : "  ")));
  });
  return lines.join("\n");
}

function parseFlags(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string | boolean> = {};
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
    "  cf status                                         Torch-style 'Whose turn?' queue dump",
    "  cf ready                                          List unblocked leaf tasks",
    "  cf tree [root-id]                                 Display hierarchical task tree",
    "  cf add <title> [--repo o/r] [--prompt text] [--parent id] [--after id] [--priority n]",
    "  cf split <parent-id> <title1> <title2>... [--chain]",
    "  cf dep <task-id> <blocked-by-id>                  Mark task blocked by another task",
    "  cf retry <task-id> | cf cancel <task-id>",
  ].join("\n"));
}

async function main() {
  const { pos, flags } = parseFlags(process.argv.slice(2));
  const cmd = pos[0];
  if (!cmd || flags.help) { usage(); process.exit(0); }
  const useLocal = Boolean(flags.local || process.env.CODEFLOW_LOCAL === "1");
  const localStore = useLocal ? new SqliteTaskStore() : null;

  try {
    if (cmd === "status") {
      const q = localStore ? buildQueueView(localStore) : await api<QueueView>("/api/queue");
      console.log(flags.json ? JSON.stringify(q, null, 2) : formatStatus(q));
      return;
    }
    if (cmd === "ready") {
      const list = localStore ? localStore.listReady() : await api<Task[]>("/api/ready");
      console.log(flags.json ? JSON.stringify(list, null, 2) : (list.length ? list.map((t) => `${t.id}\t${t.priority}\t${t.repo}\t${t.title}`).join("\n") : "(no ready tasks)"));
      return;
    }
    if (cmd === "tree") {
      const root = pos[1];
      const nodes = localStore ? localStore.getTree(root) : await api<TaskNode[]>(`/api/tree${root ? `?root=${encodeURIComponent(root)}` : ""}`);
      console.log(flags.json ? JSON.stringify(nodes, null, 2) : (nodes.length ? formatTree(nodes) : "(empty tree)"));
      return;
    }
    if (cmd === "add") {
      const title = pos.slice(1).join(" ").trim();
      const repo = (flags.repo ? String(flags.repo) : detectCurrentRepo()) || "";
      if (!title) throw new Error("Usage: cf add <title> [--repo owner/repo]");
      if (!repo) throw new Error("Could not infer repo from git remote; pass --repo owner/name");
      const input = {
        repo, title,
        prompt: flags.prompt ? String(flags.prompt) : "",
        parent_id: flags.parent ? String(flags.parent) : null,
        blocked_by: flags.after ? String(flags.after).split(",").map((s) => s.trim()).filter(Boolean) : [],
        priority: flags.priority !== undefined ? Number(flags.priority) : undefined,
      };
      const task = localStore ? localStore.createTask(input) : await api<Task>("/api/tasks", { method: "POST", body: JSON.stringify(input) });
      console.log(flags.json ? JSON.stringify(task, null, 2) : `Created ${task.id} (${task.repo}): ${task.title}`);
      return;
    }
    if (cmd === "split") {
      const [parentId, ...titles] = pos.slice(1);
      if (!parentId || titles.length === 0) throw new Error("Usage: cf split <parent-id> <child1> <child2>... [--chain]");
      const tree = localStore ? localStore.getTree(parentId) : await api<TaskNode[]>(`/api/tree?root=${encodeURIComponent(parentId)}`);
      const parent = flattenTree(tree).find((t) => t.id === parentId);
      if (!parent) throw new Error(`Parent task not found: ${parentId}`);
      const created: Task[] = [];
      let prevId: string | undefined;
      for (const title of titles) {
        const input = { repo: parent.repo, title, parent_id: parentId, blocked_by: flags.chain && prevId ? [prevId] : [] };
        const t = localStore ? localStore.createTask(input) : await api<Task>("/api/tasks", { method: "POST", body: JSON.stringify(input) });
        created.push(t);
        prevId = t.id;
      }
      console.log(flags.json ? JSON.stringify(created, null, 2) : created.map((t) => `Created ${t.id} under ${parentId}: ${t.title}`).join("\n"));
      return;
    }
    if (cmd === "dep") {
      const [, taskId, blockerId] = pos;
      if (!taskId || !blockerId) throw new Error("Usage: cf dep <task-id> <blocked-by-id>");
      if (localStore) localStore.addDep(taskId, blockerId);
      else await api(`/api/tasks/${encodeURIComponent(taskId)}/dep`, { method: "POST", body: JSON.stringify({ blocked_by: blockerId }) });
      console.log(`${taskId} now waits on ${blockerId}`);
      return;
    }
    if (cmd === "retry" || cmd === "cancel") {
      const id = pos[1];
      if (!id) throw new Error(`Usage: cf ${cmd} <task-id>`);
      const t = localStore
        ? localStore.updateTask(id, cmd === "retry" ? { status: "queued", step: null, notes: null } : { status: "blocked", step: null, notes: "Cancelled by user" })
        : await api<Task>(`/api/tasks/${encodeURIComponent(id)}/${cmd}`, { method: "POST" });
      console.log(flags.json ? JSON.stringify(t, null, 2) : `${t.id} -> ${t.status}`);
      return;
    }
    throw new Error(`Unknown command: ${cmd}`);
  } finally {
    localStore?.close();
  }
}

if (import.meta.main) {
  main().catch((err) => { console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`); process.exit(1); });
}
