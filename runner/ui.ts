#!/usr/bin/env bun
import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { flattenTree, SqliteTaskStore, type Task, type TaskNode, type TaskPatch, type TaskStore } from "./store.ts";

export interface QueueView { needs_you: Task[]; working: Task[]; ready: Task[]; blocked: Task[]; done: Task[]; repos: string[]; }
export interface PlanNode { key?: string; title: string; prompt?: string; priority?: number; after?: string[]; slices?: PlanNode[]; repo?: string; }

export function buildQueueView(store: TaskStore): QueueView {
  const all = flattenTree(store.getTree()), ready = store.listReady(), readyIds = new Set(ready.map((t) => t.id));
  const needs_you: Task[] = [], working: Task[] = [], blocked: Task[] = [], done: Task[] = [];
  const repoSet = new Set<string>(["richardmthompson/codeflow", "richardmthompson/salesbot"]);
  for (const t of all) {
    repoSet.add(t.repo);
    if (t.status === "pr_open" || t.status === "blocked" || t.status === "failed") needs_you.push(t);
    else if (t.status === "running" || t.status === "reviewing") working.push(t);
    else if (t.status === "queued" && !readyIds.has(t.id)) blocked.push(t);
    else if (t.status === "done") done.push(t);
  }
  done.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  return { needs_you, working, ready, blocked, done: done.slice(0, 30), repos: [...repoSet].sort() };
}

/** Atomically validates & creates a full epic/slice tree + dependency edges inside one DB transaction. */
export function importPlan(store: TaskStore, plan: PlanNode, fallbackRepo = ""): TaskNode[] {
  const repo = (plan.repo || fallbackRepo || "").trim();
  if (!repo) throw new Error("Plan requires 'repo'");
  const keys = new Set<string>();
  const validate = (s: PlanNode) => {
    if (!s || typeof s !== "object" || Array.isArray(s) || !s.title?.trim()) throw new Error("Every plan node requires a non-empty 'title'");
    if (s.slices !== undefined && !Array.isArray(s.slices)) throw new Error("'slices' must be an array");
    if (s.after !== undefined && (!Array.isArray(s.after) || s.after.some((x) => typeof x !== "string"))) throw new Error("'after' must be an array of strings");
    if (s.key) { if (keys.has(s.key)) throw new Error(`Duplicate slice key: ${s.key}`); keys.add(s.key); }
    for (const c of s.slices ?? []) validate(c);
  };
  const checkRefs = (s: PlanNode) => { for (const a of s.after ?? []) if (!keys.has(a) && !a.startsWith("cf-")) throw new Error(`Unknown 'after' key: ${a}`); for (const c of s.slices ?? []) checkRefs(c); };
  validate(plan); checkRefs(plan);
  const run = () => {
    const keyToId = new Map<string, string>(), pending: [string, string][] = [];
    let rootId = "";
    const addNode = (s: PlanNode, parentId: string | null) => {
      const t = store.createTask({ repo, title: s.title, prompt: s.prompt ?? "", parent_id: parentId, priority: s.priority });
      if (!rootId) rootId = t.id;
      if (s.key) keyToId.set(s.key, t.id);
      for (const a of s.after ?? []) pending.push([t.id, a]);
      for (const c of s.slices ?? []) addNode(c, t.id);
    };
    addNode(plan, null);
    for (const [id, ref] of pending) store.addDep(id, keyToId.get(ref) ?? ref);
    return store.getTree(rootId);
  };
  return store instanceof SqliteTaskStore ? store.withTx(run) : run();
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });

/** Resolves a task log strictly inside logsDir, enforcing symlink containment. */
export function resolveSafeLogPath(taskId: string, logsDir: string): string | null {
  if (!/^[A-Za-z0-9._-]+$/.test(taskId) || !existsSync(logsDir)) return null;
  const candidate = join(logsDir, `${taskId}.log`);
  if (!existsSync(candidate)) return null;
  return realpathSync(candidate).startsWith(realpathSync(logsDir) + sep) ? realpathSync(candidate) : null;
}

function readTail(path: string | null, maxBytes = 32_768): string {
  if (!path || !existsSync(path)) return "";
  const size = statSync(path).size, start = Math.max(0, size - maxBytes), fd = openSync(path, "r");
  try { const b = Buffer.alloc(size - start); readSync(fd, b, 0, b.length, start); return b.toString("utf8"); } finally { closeSync(fd); }
}

function streamTaskLogs(store: TaskStore, id: string, logsDir: string): Response {
  const find = () => flattenTree(store.getTree()).find((t) => t.id === id);
  if (!find()) return json({ error: "Task not found" }, 404);
  let timer: ReturnType<typeof setInterval> | undefined, offset = 0;
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      const send = (ev: string, data: unknown) => ctrl.enqueue(enc.encode(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`));
      const poll = () => {
        const task = find(); if (!task) { clearInterval(timer); ctrl.close(); return; }
        const safePath = resolveSafeLogPath(id, logsDir);
        if (safePath) {
          const size = statSync(safePath).size; if (size < offset) offset = 0;
          if (size > offset) { const fd = openSync(safePath, "r"); try { const b = Buffer.alloc(size - offset); readSync(fd, b, 0, b.length, offset); offset = size; send("log", b.toString("utf8")); } finally { closeSync(fd); } }
        }
        send("status", { status: task.status, step: task.step, pr_url: task.pr_url, notes: task.notes });
      };
      poll(); timer = setInterval(() => { try { poll(); } catch { clearInterval(timer); } }, 750);
    },
    cancel() { if (timer) clearInterval(timer); },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } });
}

const PUBLIC_PATCH_KEYS: (keyof TaskPatch)[] = ["title", "prompt", "priority", "notes"];
function sanitizePublicPatch(raw: unknown): TaskPatch {
  if (!raw || typeof raw !== "object") throw new Error("Invalid patch body");
  const src = raw as Record<string, unknown>, out: TaskPatch = {};
  for (const k of Object.keys(src)) {
    if (!PUBLIC_PATCH_KEYS.includes(k as keyof TaskPatch)) throw new Error(`Field '${k}' is not patchable via API`);
    if (k === "priority" && (typeof src[k] !== "number" || !Number.isFinite(src[k]))) throw new Error("priority must be a finite number");
    (out as Record<string, unknown>)[k] = src[k];
  }
  return out;
}

function checkMutationSecurity(req: Request, needsJsonBody: boolean): Response | null {
  const origin = req.headers.get("origin"), host = req.headers.get("host");
  if (origin) { try { if (!host || new URL(origin).host !== host) return json({ error: "Cross-origin mutation rejected" }, 403); } catch { return json({ error: "Invalid Origin header" }, 403); } }
  if (needsJsonBody && !(req.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return json({ error: "Content-Type must be application/json" }, 415);
  return null;
}

const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>codeflow — Queue</title><style>
:root{color-scheme:dark;--bg:#0d1117;--card:#161b22;--bd:#30363d;--tx:#e6edf3;--mut:#8b949e;--acc:#58a6ff;--ok:#3fb950;--warn:#d29922;--err:#f85149}
*{box-sizing:border-box}body{margin:0;font:14px/1.45 ui-sans-serif,system-ui,sans-serif;background:var(--bg);color:var(--tx)}
header{display:flex;justify-content:space-between;align-items:center;padding:12px 20px;border-bottom:1px solid var(--bd);background:var(--card)}
main{max-width:1160px;margin:0 auto;padding:16px 20px;display:grid;grid-template-columns:1fr 340px;gap:16px}@media(max-width:900px){main{grid-template-columns:1fr}}
h1{font-size:16px;margin:0}h2{font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--mut);margin:16px 0 8px}
.sec-needs h2{color:var(--warn)}.sec-work h2{color:var(--acc)}.sec-done h2{color:var(--ok)}
.card{background:var(--card);border:1px solid var(--bd);border-radius:8px;padding:10px 12px;margin-bottom:8px}.row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}.meta{font-size:12px;color:var(--mut)}
.badge{font-size:11px;padding:2px 6px;border-radius:4px;background:#21262d;border:1px solid var(--bd)}.b-pr_open{color:var(--warn);border-color:var(--warn)}.b-failed,.b-blocked{color:var(--err);border-color:var(--err)}.b-running,.b-reviewing{color:var(--acc);border-color:var(--acc)}.b-done{color:var(--ok);border-color:var(--ok)}
button,input,textarea{font:inherit;color:var(--tx);background:#0d1117;border:1px solid var(--bd);border-radius:6px;padding:6px 8px}button{cursor:pointer;background:#21262d;font-size:12px}button:hover{border-color:var(--acc)}button.pri{background:#1f6feb;border-color:#388bfd}
a{color:var(--acc);text-decoration:none}form{display:flex;flex-direction:column;gap:8px}textarea{min-height:80px;resize:vertical}
#logbox{background:#010409;border:1px solid var(--bd);border-radius:8px;padding:10px;font:12px/1.4 ui-monospace,monospace;max-height:360px;overflow:auto;white-space:pre-wrap;display:none}.tree-node{margin-left:16px;border-left:1px solid var(--bd);padding-left:10px}
</style></head><body>
<header><h1>codeflow <span class="meta" id="hdr"></span></h1><div class="row"><button data-ui="view" id="vbtn">Tree View</button><button data-ui="refresh">Refresh</button></div></header>
<main><section><pre id="logbox"></pre><div id="queue"></div><div id="tree" style="display:none"></div></section>
<aside class="card" style="align-self:start"><h2 style="margin-top:0">Enqueue Task</h2>
  <form id="addForm">
    <input name="repo" list="repos" placeholder="owner/repo" required><datalist id="repos"></datalist>
    <input name="title" placeholder="Short task title" required>
    <textarea name="prompt" placeholder="Brief / acceptance criteria (optional)"></textarea>
    <div class="row"><input name="parent_id" placeholder="Parent ID" style="flex:1"><input name="blocked_by" placeholder="Blocked by ID" style="flex:1"></div>
    <button type="submit" class="pri">Enqueue</button>
  </form>
</aside></main><script>
let mode="queue",es=null;
const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const safeUrl=u=>typeof u==="string"&&u.startsWith("https://")?u:"";
const api=(p,o)=>fetch(p,{headers:{"content-type":"application/json"},...o}).then(async r=>{const d=await r.json();if(!r.ok)throw new Error(d.error||r.status);return d});
const btn=(act,id,lbl,extra="")=>'<button data-act="'+act+'" data-id="'+esc(id)+'"'+extra+'>'+lbl+'</button>';
function card(t,sec){
  const pr=safeUrl(t.pr_url),p=Number(t.priority)||100,btns=[];
  if(pr)btns.push('<a class="badge" target="_blank" href="'+esc(pr)+'">'+(t.status==="blocked"?"View Draft PR ↗":"View PR ↗")+'</a>');
  btns.push(btn("log",t.id,"Log"));
  if(sec==="ready"){btns.push(btn("pri",t.id,"↑",' data-p="'+(p-10)+'"'));btns.push(btn("pri",t.id,"↓",' data-p="'+(p+10)+'"'));}
  if(["running","reviewing","queued"].includes(t.status))btns.push(btn("cancel",t.id,"Cancel"));
  if(["failed","blocked","pr_open"].includes(t.status)){
    if(t.branch)btns.push(btn("continue",t.id,"Continue",' class="pri"'));
    if(t.status!=="pr_open")btns.push(btn("retry",t.id,t.branch?"Rebuild":"Retry"));
    btns.push(btn("done",t.id,"Mark Done"));
  }
  const deps=t.blocked_by?.length?" · waits on "+t.blocked_by.join(", "):"",step=t.step?" · step:"+t.step:"";
  const cost=typeof t.cost_usd==="number"?" · $"+t.cost_usd.toFixed(2):"";
  return '<div class="card"><div class="row"><div><strong>'+esc(t.title)+'</strong> <span class="badge b-'+esc(t.status)+'">'+esc(t.status)+'</span>'
    +'</div><div class="row">'+btns.join("")+'</div></div><div class="meta">'+esc(t.id)+' · '+esc(t.repo)+esc(step)+esc(deps)
    +(t.duration_ms?" · "+Math.round(t.duration_ms/1000)+"s":"")+cost+(t.notes?" · "+esc(t.notes):"")+'</div></div>';
}
const renderTree=ns=>ns.map(n=>'<div class="tree-node">'+card(n,"tree")+(n.children?.length?renderTree(n.children):"")+'</div>').join("");
async function refresh(){
  const q=await api("/api/queue");
  document.getElementById("hdr").textContent=q.needs_you.length+" needs you · "+q.working.length+" working · "+q.ready.length+" ready";
  const dl=document.getElementById("repos");
  if(!dl.children.length){dl.innerHTML=q.repos.map(r=>'<option value="'+esc(r)+'">').join("");if(!document.querySelector('[name=repo]').value)document.querySelector('[name=repo]').value=q.repos[0]||"";}
  const secs=[["NEEDS YOU","sec-needs",q.needs_you,"needs"],["WORKING","sec-work",q.working,"work"],["READY","sec-ready",q.ready,"ready"],["BLOCKED","sec-blk",q.blocked,"blk"],["DONE","sec-done",q.done,"done"]];
  document.getElementById("queue").innerHTML=secs.map(([l,c,a,k])=>'<div class="'+c+'"><h2>'+l+' ('+a.length+')</h2>'+(a.length?a.map(t=>card(t,k)).join(""):'<div class="meta">None</div>')+'</div>').join("");
  if(mode==="tree"){const tr=await api("/api/tree");document.getElementById("tree").innerHTML=tr.length?renderTree(tr):'<div class="meta">Empty</div>';}
}
function watchLog(id){
  if(es)es.close();const lb=document.getElementById("logbox");lb.style.display="block";lb.textContent="=== Streaming "+id+" ===\\n";
  es=new EventSource("/api/tasks/"+encodeURIComponent(id)+"/logs");
  es.addEventListener("log",e=>{lb.textContent+=JSON.parse(e.data);lb.scrollTop=lb.scrollHeight;});
  es.addEventListener("status",e=>{if(["done","failed","pr_open","blocked"].includes(JSON.parse(e.data).status)&&es){es.close();refresh();}});
}
document.addEventListener("click",async e=>{
  const el=e.target.closest("button");if(!el)return;
  if(el.dataset.ui==="refresh")return refresh();
  if(el.dataset.ui==="view"){mode=mode==="queue"?"tree":"queue";document.getElementById("queue").style.display=mode==="queue"?"":"none";document.getElementById("tree").style.display=mode==="tree"?"":"none";document.getElementById("vbtn").textContent=mode==="queue"?"Tree View":"Queue View";return refresh();}
  const {act,id,p}=el.dataset;if(!act||!id)return;
  if(act==="log")watchLog(id);
  else if(act==="pri"){await api("/api/tasks/"+encodeURIComponent(id),{method:"PATCH",body:JSON.stringify({priority:Number(p)})});refresh();}
  else if(act==="continue"){const note=prompt("Instructions for follow-up fix turn on existing branch (leave blank to address review findings):");if(note===null)return;await api("/api/tasks/"+encodeURIComponent(id)+"/continue",{method:"POST",body:JSON.stringify({notes:note})});refresh();}
  else if(act==="retry"||act==="cancel"||act==="done"){if(act==="retry"&&!confirm("Rebuild from origin/main (discards unmerged branch changes)?"))return;await api("/api/tasks/"+encodeURIComponent(id)+"/"+act,{method:"POST"});refresh();}
});
document.getElementById("addForm").onsubmit=async e=>{
  e.preventDefault();const f=new FormData(e.target);
  const body={repo:f.get("repo"),title:f.get("title"),prompt:f.get("prompt")||""};
  if(f.get("parent_id"))body.parent_id=f.get("parent_id").trim();
  if(f.get("blocked_by"))body.blocked_by=f.get("blocked_by").split(",").map(s=>s.trim()).filter(Boolean);
  await api("/api/tasks",{method:"POST",body:JSON.stringify(body)});e.target.reset();refresh();
};
refresh();setInterval(refresh,3000);
</script></body></html>`;

export function createUiServer(store: TaskStore, opts?: { host?: string; port?: number; logsDir?: string }) {
  const hostname = opts?.host ?? process.env.CODEFLOW_HOST ?? "100.111.237.75";
  const port = opts?.port ?? (Number(process.env.CODEFLOW_PORT) || 8780);
  const logsDir = opts?.logsDir ?? process.env.CODEFLOW_LOGS_DIR ?? join(homedir(), ".codeflow", "logs");
  return Bun.serve({
    hostname, port,
    async fetch(req) {
      const url = new URL(req.url), { pathname } = url;
      try {
        if (req.method === "GET" && pathname === "/") return new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
        if (req.method === "GET" && pathname === "/api/health") return json({ ok: true, count: flattenTree(store.getTree()).length });
        if (req.method === "GET" && pathname === "/api/queue") return json(buildQueueView(store));
        if (req.method === "GET" && pathname === "/api/tree") return json(store.getTree(url.searchParams.get("root") || undefined));
        if (req.method === "GET" && pathname === "/api/ready") return json(store.listReady());
        if (req.method === "POST" && pathname === "/api/tasks") { const err = checkMutationSecurity(req, true); if (err) return err; return json(store.createTask(await req.json()), 201); }
        if (req.method === "POST" && pathname === "/api/plan") { const err = checkMutationSecurity(req, true); if (err) return err; return json(importPlan(store, await req.json()), 201); }
        const m = pathname.match(/^\/api\/tasks\/([^/]+)(?:\/(dep|cancel|retry|continue|done|logs))?$/);
        if (m) {
          const [, id, sub] = m;
          if (!sub && req.method === "GET") {
            const task = flattenTree(store.getTree()).find((t) => t.id === id);
            return task ? json({ ...task, log_tail: readTail(resolveSafeLogPath(id, logsDir)) }) : json({ error: "Not found" }, 404);
          }
          if (!sub && req.method === "PATCH") { const err = checkMutationSecurity(req, true); if (err) return err; return json(store.updateTask(id, sanitizePublicPatch(await req.json()))); }
          if (sub === "dep" && req.method === "POST") { const err = checkMutationSecurity(req, true); if (err) return err; store.addDep(id, ((await req.json()) as { blocked_by: string }).blocked_by); return json({ ok: true }); }
          if (sub === "continue" && req.method === "POST") {
            const err = checkMutationSecurity(req, true); if (err) return err;
            const body = (await req.json()) as { notes?: string };
            return json(store.updateTask(id, { status: "queued", step: "resume", notes: (body.notes || "").trim() || "Address open review findings on existing branch" }));
          }
          if ((sub === "cancel" || sub === "retry" || sub === "done") && req.method === "POST") {
            const err = checkMutationSecurity(req, false); if (err) return err;
            const patch = sub === "cancel" ? { status: "blocked" as const, step: null, notes: "Cancelled by user" }
              : sub === "done" ? { status: "done" as const, step: null, notes: "Marked done by user" }
              : { status: "queued" as const, step: null, notes: null };
            return json(store.updateTask(id, patch));
          }
          if (sub === "logs" && req.method === "GET") return streamTaskLogs(store, id, logsDir);
        }
        return json({ error: "Not found" }, 404);
      } catch (err) { return json({ error: err instanceof Error ? err.message : String(err) }, 400); }
    },
  });
}

if (import.meta.main) { const srv = createUiServer(new SqliteTaskStore()); console.log(`codeflow UI listening on http://${srv.hostname}:${srv.port}`); }
