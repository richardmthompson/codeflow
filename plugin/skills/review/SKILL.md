---
name: review
description: |
  Run an independent, fresh-context cross-model code review on the current
  branch diff using `review-diff` (Codex reviewing Claude, or Claude reviewing
  Codex). Enforces proportional triggering and a 1-fix-round cap.
---

# /review — Cross-Model Fresh-Context Diff Review

Self-review in the same context/model family systematically misses bugs. This skill delegates diff review to an opposite-family model in a clean, read-only context.

## Steps

1. **Run the standalone reviewer with the OPPOSITE model family explicitly named:**
   - If you are **Claude** (or another non-OpenAI model):
     ```bash
     review-diff --base origin/main --reviewer codex
     ```
   - If you are **Codex** (OpenAI):
     ```bash
     review-diff --base origin/main --reviewer claude
     ```
   - Pass `--spec <path>` if a brief/spec exists for this change.
   - Pass `--uncommitted` to review working-tree changes before committing.
   - Pass `--force` to review even when below the 60 non-test LOC threshold.
2. **Respect proportional skipping:**
   - If `review-diff` prints `REVIEW_SKIPPED` (under 60 non-test LOC and no risky paths touched), stop—no review is owed.
3. **Handle results:**
   - **Exit `0` (`PASS`):** Summarize any `[WARNING]` items in the PR description and proceed.
   - **Exit `1` (`FAIL` — ≥1 `[CRITICAL]` finding):**
     - Fix **only** valid `[CRITICAL]` findings with targeted tests.
     - Re-run `review-diff` **once** (delta verification).
     - If Round 2 still exits `1`, **stop immediately**—do not run a Round 3. Present the remaining findings to the human with your recommendation (fix / accept / defer).
   - **Exit `2` (tool/size/auth error):** Report the exact error. Never substitute a same-session self-review and claim cross-model review passed.
