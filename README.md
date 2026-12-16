# codeflow

Minimal, standalone coding workflow, cross-model diff reviewer, and always-on VPS queue runner. Zero external npm dependencies (Bun native).

## What Lives Here

| Component | Path | LOC Budget | Purpose |
|---|---|---|---|
| Cross-model diff reviewer | `bin/review-diff.ts` | ≤ 250 | Fresh-context opposite-family diff review (correctness, security, spec, structural bloat) |
| User-scope plugin & skills | `plugin/` | ≤ 350 | `coding-standards.md` rule + `/grill`, `/review`, `/verify` skills installed globally |
| TaskStore + SQLite default | `runner/store.ts` | ≤ 200 | 5-method `TaskStore` interface with hierarchical `parent`/`blocks`/`discovered_from` tree |
| VPS worker daemon | `runner/worker.ts` | ≤ 400 | Deterministic worktree → agent → test → `review-diff` → PR lifecycle |
| Viewable Queue UI & API | `runner/ui.ts` | ≤ 250 | Tailscale-only "Whose turn is it?" web queue + live SSE logs + JSON API |
| Queue CLI | `runner/cli.ts` | ≤ 200 | `cf add`, `cf split`, `cf dep`, `cf ready`, `cf tree`, `cf status`, `cf retry`, `cf cancel` |
| External CI gate | `workflows/codeflow-gate.yml` | ≤ 165 | GitHub Actions fast test, `high-risk` PR labeler, and isolated Tier 1 auto-merge job |

## Core Principles

1. **Scripts own all mechanical actions** (worktrees, branch cuts, tests, `review-diff`, push, PR creation). Agents only do cognitive work.
2. **External enforcement only:** GitHub branch protection + CI enforce merges and tests. No in-sandbox bash-regex guards or provenance theater.
3. **Proportional ceremony:** Changes <60 non-test LOC on non-risky paths skip upfront specs and cross-model review.
4. **Works in any repo:** Installed at user scope—zero monorepo coupling required.

---

## Quickstart (Local / Interactive)

Requires [Bun](https://bun.sh), `git`, `gh`, and `claude` / `codex` CLIs.

```bash
git clone https://github.com/richardmthompson/codeflow.git
cd codeflow
./install.sh            # Install symlinks at user scope
./install.sh --uninstall # Remove only symlinks owned by this repo
```

`install.sh` links:
- `~/.local/bin/review-diff` and `~/.local/bin/cf`
- Skills (`grill`, `review`, `verify`) into `~/.{agents,claude,codex}/skills/` and `~/.gemini/config/skills/`
- Global coding standards rule into `~/.claude/rules/codeflow-standards.md`, `~/.gemini/config/rules/codeflow-standards.md`, and a fenced managed block in `~/.codex/AGENTS.md`

### Interactive Commands

- `/grill` — Short clarification interview for ambiguous or multi-PR work; outputs a 1-page brief with observable acceptance criteria.
- `/review` — Runs `review-diff` when non-test diff ≥ 60 LOC or touches risky paths; caps at 1 fix round + 1 delta check.
- `/verify` — Fresh-context verification against the real running UI/API/CLI surface.
- `review-diff` directly:
  ```bash
  review-diff --base origin/main --check-only   # Check whether review is required
  review-diff --base origin/main --reviewer codex
  ```
  Exit codes: `0` = PASS (or skipped), `1` = CRITICAL findings, `2` = tool/size/auth error.

---

## Per-Repo Configuration (`.codeflow.json`)

Optional file at the root of any repo using `codeflow`:

```json
{
  "test_cmd": "bun test",
  "review_threshold_loc": 60,
  "risk_paths": ["bin/*", "runner/*", "workflows/*", ".github/*"]
}
```

If omitted, `codeflow` auto-detects `bun test` (`package.json`) or `pytest` (`pyproject.toml`) and uses built-in risk patterns (`auth/`, `migrations/`, `*.sql`, `.github/`, `infra/`, `.env*`, secrets/keys, lockfiles/manifests).

---

## Queue CLI (`cf`) & Tailscale Queue UI

Point `cf` at your VPS Queue UI (or use `--local` / `CODEFLOW_LOCAL=1` for local SQLite):

```bash
export CODEFLOW_API_URL="http://<tailscale-ip>:8780"

cf status                                                # "Whose turn?" dump (NEEDS YOU / WORKING / READY / BLOCKED / DONE)
cf add "Fix billing webhook retry" --file brief.md       # Infers owner/repo from git origin (--prompt or --file)
cf plan plan.json                                        # Enqueue an epic brief + nested slices + dependencies in one shot
cf split <parent-id> "Add schema" "Wire handler" --chain # Subdivide into ordered child leaves
cf dep <task-id> <blocked-by-id>                         # Cycle-checked dependency (including inherited blockers)
cf ready                                                 # Unblocked leaf tasks
cf tree [root-id]                                        # Hierarchical tree view
cf cancel <id> | cf retry <id>
```

The web UI (`http://<tailscale-ip>:8780/`) provides the same "Whose turn?" layout, expandable parent→child tree view, live SSE log streaming, task creation, priority reorder, cancel, retry, and 1-click GitHub PR links.

### HTTP API Summary

| Method & Path | Purpose |
|---|---|
| `GET /` | Single-page "Whose turn?" Queue UI |
| `GET /api/health` | `{ ok: true, count }` |
| `GET /api/queue` | Grouped `{ needs_you, working, ready, blocked, done, repos }` |
| `GET /api/tree[?root=<id>]` | Hierarchical task tree |
| `GET /api/ready` | Unblocked leaf tasks |
| `POST /api/tasks` | Enqueue task (`Content-Type: application/json`, same-origin) |
| `PATCH /api/tasks/:id` | Update `title`, `prompt`, `priority` (finite number), or `notes` |
| `POST /api/tasks/:id/dep` | Add cycle-checked `{ blocked_by }` dependency |
| `POST /api/tasks/:id/cancel` / `retry` | Cancel active/queued job or re-queue failed/blocked task |
| `GET /api/tasks/:id/logs` | Live SSE stream (`event: log` / `event: status`) |

---

## External CI Gate (`codeflow-gate.yml`)

Adopt in any repo by adding `.github/workflows/ci.yml`:

```yaml
name: CI
on:
  pull_request:
    branches: [main]
permissions:
  contents: write
  issues: write
  pull-requests: write
jobs:
  codeflow-gate:
    uses: richardmthompson/codeflow/.github/workflows/codeflow-gate.yml@main
    with:
      runs_on: self-hosted # or ubuntu-latest
      auto_merge: "false"  # set "true" only on Tier 1 internal repos
```

Then enable GitHub branch protection on `main` requiring PRs and the `codeflow-gate` status check. On public repos with a self-hosted runner, require maintainer approval for all external fork PRs.

---

## VPS Runner Operations

Run on a hardened Linux VPS with **two separate non-sudo users** (`gh-runner` for GitHub Actions, `coderunner` for `codeflow-ui` + `codeflow-worker`), neither in `sudo` or `docker`, isolated via `0750` home directories and systemd `ProtectSystem=strict` / `PrivateTmp=true` / `NoNewPrivileges=true` / `InaccessiblePaths`.

### Environment Variables (`/home/coderunner/.config/codeflow/env`, mode `0600`)

| Variable | Default | Description |
|---|---|---|
| `CODEFLOW_HOST` | `100.111.237.75` | Bind address for `runner/ui.ts` (Tailscale IP only — never `0.0.0.0`) |
| `CODEFLOW_PORT` | `8780` | Queue UI / API port |
| `CODEFLOW_DB` | `~/.codeflow/queue.db` | SQLite queue database path (WAL mode) |
| `CODEFLOW_BUILDER` | `claude` | Primary builder CLI (`claude` or `codex`); `review-diff` auto-picks opposite family |
| `CODEFLOW_MODEL` | `sonnet` / `gpt-5.4` | Builder model |
| `CODEFLOW_EFFORT` | `high` | Builder reasoning effort |
| `CODEFLOW_MAX_CONCURRENT` | `2` | Max concurrent tasks across distinct repos (always max 1 per repo) |
| `CODEFLOW_TASK_TIMEOUT_MS` | `3600000` | Per-turn wall-clock timeout (60 min) with process-group teardown & salvage-on-timeout |
| `CODEFLOW_REVIEW_MAX_KB` | `400` | Max prompt size (KB) passed to `review-diff` |
| `GH_TOKEN` | *(from `gh` config)* | Fine-grained GitHub PAT (Contents/PRs/Issues/Actions, no `main` bypass) |
| `CODEFLOW_TELEGRAM_TOKEN` / `CODEFLOW_TELEGRAM_CHAT_ID` | *(unset)* | Optional Telegram alerts when a PR opens or a task fails/blocks |

### Development & Tests

```bash
bun test   # Runs all unit, API/SSE, CSRF/XSS, local git worktree, and LOC budget tests (<1s)
```
