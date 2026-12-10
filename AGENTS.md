# codeflow

Standalone coding workflow, cross-model reviewer, and Matrix VPS runner.

## Rules for Editing This Repo

- **Zero external npm dependencies:** Use Bun built-ins (`bun:sqlite`, `Bun.serve`, `Bun.spawn`, `bun:test`).
- **Respect LOC budgets** in `README.md`. Never re-introduce bespoke state-machine metadata, bash-regex PreToolUse guards, or SHA-256 provenance theater.
- **Tests:** Run `bun test` before committing. Keep tests fast (<5 seconds total).
- **No AI attribution** in commits or PRs.
