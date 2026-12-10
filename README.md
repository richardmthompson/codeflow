# codeflow

Minimal, standalone coding workflow that improves output over a bare frontier model without ceremony bloat. Zero external npm dependencies (Bun native).

## What Lives Here

| Component | Path | LOC Budget | Purpose |
|---|---|---|---|
| Cross-model diff reviewer | `bin/review-diff.ts` | ≤ 250 | Fresh-context opposite-family diff review (correctness, security, spec, structural bloat) |
| User-scope plugin & skills | `plugin/` | ≤ 350 | `coding-standards.md` rule + `/grill`, `/review`, `/verify` skills installed globally |
| TaskStore + SQLite default | `runner/store.ts` | ≤ 200 | 5-method `TaskStore` interface with composable `parent`/`blocks`/`discovered_from` tree |
| Matrix VPS worker daemon | `runner/worker.ts` | ≤ 400 | Deterministic worktree → agent → test → `review-diff` → PR lifecycle |
| Viewable Queue UI & API | `runner/ui.ts` | ≤ 250 | Tailscale-only "Whose turn is it?" web queue + live SSE logs + JSON API |
| Queue CLI | `runner/cli.ts` | ≤ 200 | `cf add`, `cf split`, `cf dep`, `cf ready`, `cf tree`, `cf status` |
| External CI gate | `workflows/codeflow-gate.yml` | ≤ 80 | GitHub Actions fast test + deterministic risk-path labeler |

## Core Principles

1. **Scripts own all mechanical actions** (worktrees, branch cuts, tests, `review-diff`, push, PR creation). Agents only do cognitive work.
2. **External enforcement only:** GitHub branch protection + CI enforce merges and tests. No in-sandbox bash-regex guards or provenance theater.
3. **Proportional ceremony:** Changes <60 non-test LOC on non-risky paths skip upfront specs and cross-model review.
4. **Works in any repo:** Installed at user scope—zero `.vox/` files or central monorepo coupling required.
