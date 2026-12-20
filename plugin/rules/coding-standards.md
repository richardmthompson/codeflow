---
trigger: glob
globs: "**/*.ts, **/*.tsx, **/*.js, **/*.jsx, **/*.mjs, **/*.cjs, **/*.py, **/*.kt, **/*.kts, **/*.swift, **/*.java, **/*.go, **/*.rs, **/*.sh, **/*.sql, **/*.vue, **/*.svelte, **/*.css, **/*.html, .github/workflows/**, **/package.json, **/pyproject.toml, **/Cargo.toml, **/go.mod, .agents/rules/**, .claude/rules/**"
paths:
  - "**/*.{ts,tsx,js,jsx,mjs,cjs,py,kt,kts,swift,java,go,rs,sh,sql,vue,svelte,css,html}"
  - ".github/workflows/**"
  - "**/package.json"
  - "**/pyproject.toml"
  - "**/Cargo.toml"
  - "**/go.mod"
  - ".agents/rules/**"
  - ".claude/rules/**"
---

# Codeflow Coding Standards

Apply proportionally. The goal is better code than a bare unprompted model—not ceremony.

## 1. Clarify Before Coding (Only When Ambiguous)
- If a task has open product, UX, or architectural decisions, or spans multiple PRs, resolve them first (use `/grill` for a 1-page brief). Never silently guess on high-impact decisions.
- For clear, bounded single-PR tasks or small fixes (<60 non-test LOC), skip upfront specs and go straight to implementation.

## 2. Keep Diffs Minimal and Modular
- Scope strictly to the requested change. No drive-by refactors, speculative abstractions, or unrequested features.
- Guard against monolith growth: extract clean cohesive helpers/modules instead of appending indefinitely to large files.
- Reuse existing patterns and utilities before creating new ones.
- Update the canonical doc wholesale on design changes instead of creating duplicate summaries or appending dated patches.
- When fixing a race, teardown, or lifecycle bug, grep sibling consumers for the same pattern before moving on.
- Keep test lines proportional (~1–2x changed code lines; higher only for parsers, security boundaries, or state transitions). Add golden fixtures only when existing cases cannot cover the behavior.

## 3. Prove Behavior on the Real Surface
- Never claim completion from narrative alone or mocked unit tests when runtime behavior changed.
- Write a failing test first for bug fixes and new logic so you know the test actually exercises the behavior.
- For UI, API, CLI, or deploy changes, run the actual build/app/endpoint and verify real behavior before opening a PR (use `/verify` for fresh-context checking on non-trivial user-facing changes).
- Commit reusable tests or compact check scripts only. **Never commit raw machine outputs** (JSON dumps, logs, text captures, SVG data dumps). Keep screenshots only when a human must visually inspect layout.

## 4. Branch, Cross-Model Review, and Concise PR
- Work on a feature branch (never commit or push directly to `main`, except repos whose `AGENTS.md` opts into local-verify direct ship, e.g. `arlabs.tech`). Use a git worktree only when sharing a checkout with another active session.
- Run `/review` (`review-diff`) before opening a PR whenever non-test diff ≥ 60 LOC or touching risky paths (auth, migrations, secrets, CI/deploy, dependencies). Cap at **1 fix round + 1 delta check**; escalate remaining disagreements to the human.
- Keep PR descriptions **≤ 300 words** (≤ 150 words for small fixes). Open with a 2-sentence plain-English brief (what changed, why, and what the owner decides), then state only:
  1. **Deviations from plan / review catches** (if any)
  2. **How it was verified & anything left unverified**
- Do **not** write separate implementation walkthrough files.
- **Tier 1 auto-merge** (`VOX`, `vox-canvas`, `birdie`, `codeflow`): merges on green `codeflow-gate` when not `high-risk`, no `hold`/`do-not-merge` label, and `review-diff: PASS` is in the PR body for ≥ 60 non-test LOC.
- **Direct-ship website (`arlabs.tech`):** Interactive updates verified locally with the owner commit straight to `main`, push, and deploy on sign-off (PRs only for unattended background runs or risky infra).
- **Tier 2 (`vox-orchestrator`) / Tier 3 (Richard):** `high-risk` PRs, `salesbot` deploys, workflows/rules/deps/security, or strategy/prose.
- Never include AI attribution trailers in commits or PRs.
- For unattended background runs on the VPS runner, enqueue tasks via `cf add` / `cf plan` (or `POST /api/tasks` / `POST /api/plan` on `CODEFLOW_API_URL`, default `http://100.111.237.75:8780`); check progress with `cf status`.
