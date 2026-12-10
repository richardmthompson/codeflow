---
name: grill
description: |
  Pre-code clarification interview for ambiguous or multi-PR coding work.
  Resolves open product/architecture decisions before writing code and outputs
  a concise 1-page brief with observable acceptance criteria.
---

# /grill — Pre-Code Clarification

Use **only** when a task has genuine ambiguity (product behavior, UX trade-offs, architecture, data model) or spans multiple PRs. Skip for clear fixes and single-session changes under ~60 lines.

## Process

1. **Read relevant code first** so you never ask questions the codebase already answers.
2. **Ask crisp, high-leverage questions** (5–20 max, grouped by topic). For every question, include your **recommended default** so the user can accept quickly.
3. Focus strictly on decisions that change code shape:
   - Exact user-visible behavior and edge cases
   - Non-goals / explicit out-of-scope cuts
   - Interfaces, data boundaries, and failure modes
   - Risky areas (auth, migrations, external side effects)
4. **Stop as soon as open decisions are resolved.** Do not interrogate settled details.

## Output (1-Page Brief)

Output a concise brief (inline, or saved only if multi-PR work needs persistence) with exactly four short sections:

1. **Decisions:** Bullet list of resolved choices and trade-offs.
2. **Non-Goals:** What this work explicitly does *not* do.
3. **Vertical PR Slices** *(only if >1 PR)*: Ordered, independently mergeable PRs (1–2 lines each + dependencies).
4. **Acceptance Criteria:** Concrete, observable `Given / When / Then` checks (or numbered verifiable behaviors) that tests or `/verify` can prove directly.

For multi-PR work handed off to the unattended runner, offer to write and enqueue a `cf plan <plan.json>` file (epic brief + slices with per-slice acceptance criteria and `after` dependencies). Keep the brief proportional to the ambiguity—never pad a simple feature into a multi-page spec.
