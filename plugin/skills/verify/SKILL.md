---
name: verify
description: |
  Fresh-context real-surface verification for UI, API, or CLI changes. Launches
  a clean read-only subagent against the running app to catch bugs unit tests
  miss (layout, integration, runtime failures).
---

# /verify — Fresh-Context Real-Surface Verification

Use when a change affects a running UI, HTTP API, CLI, or deployable surface. Skip for pure library/refactor changes fully proven by fast unit tests.

## Method

Dispatch a **fresh subagent** (read-only over the codebase; no builder chat history or self-report claims) with only:
1. The changed file list (`git diff --name-only origin/main...HEAD`)
2. The acceptance criteria (from the brief, PR description, or user prompt)
3. How to start/invoke the real surface (from `.codeflow.json` or repo README)
4. `DESIGN-LANGUAGE.md` path (if UI changed and the file exists)

## Subagent Instructions

- Start or invoke the **real running app/CLI/API** (never rely on mocked unit tests or the builder's summary).
- Exercise every acceptance criterion directly, plus 1 boundary and 1 negative input where inputs exist.
- For **web UI changes**: inspect changed screens with Playwright across mobile (`390px`) and desktop (`1440px`) widths, checking console errors, overflow, broken layouts, and visual hierarchy against `DESIGN-LANGUAGE.md`.
- **Do not edit source files or commit anything.**
- Report **at most 5 concrete findings** (`[CRITICAL]` for broken acceptance criteria/crashes; `[WARNING]` for visual/minor issues) with exact reproduction steps. Save screenshots *only* for visual findings a human needs to inspect; never commit raw JSON or log dumps.
- If a check genuinely cannot run safely (paid side effects, production-only, subjective feel), mark it `NOT-RUN (<reason>)`—never guess.
