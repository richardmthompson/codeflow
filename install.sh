#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_DIR="${HOME}/.local/bin"

remove_link() {
  local target="$1"
  if [ -L "$target" ]; then
    local dest
    dest="$(readlink "$target")"
    case "$dest" in
      "${REPO_ROOT}/"*) rm -f "$target" ;;
    esac
  fi
}

if [ "${1:-}" = "--uninstall" ]; then
  remove_link "${BIN_DIR}/review-diff"
  remove_link "${BIN_DIR}/cf"
  remove_link "${HOME}/.claude/rules/codeflow-standards.md"
  for skill in grill review verify; do
    remove_link "${HOME}/.agents/skills/${skill}"
    remove_link "${HOME}/.claude/skills/${skill}"
    remove_link "${HOME}/.codex/skills/${skill}"
  done
  echo "codeflow uninstalled from user scope."
  exit 0
fi

mkdir -p "$BIN_DIR" \
  "${HOME}/.agents/skills" \
  "${HOME}/.claude/skills" \
  "${HOME}/.claude/rules" \
  "${HOME}/.codex/skills"

# 1. CLI binaries
chmod +x "${REPO_ROOT}/bin/review-diff.ts" "${REPO_ROOT}/runner/cli.ts"
ln -sfn "${REPO_ROOT}/bin/review-diff.ts" "${BIN_DIR}/review-diff"
ln -sfn "${REPO_ROOT}/runner/cli.ts" "${BIN_DIR}/cf"

# 2. User-scope skills (Claude Code, Codex, shared .agents)
for skill in grill review verify; do
  src="${REPO_ROOT}/plugin/skills/${skill}"
  ln -sfn "$src" "${HOME}/.agents/skills/${skill}"
  ln -sfn "$src" "${HOME}/.claude/skills/${skill}"
  ln -sfn "$src" "${HOME}/.codex/skills/${skill}"
done

# 3. User-scope coding standards rule
ln -sfn "${REPO_ROOT}/plugin/rules/coding-standards.md" "${HOME}/.claude/rules/codeflow-standards.md"

echo "codeflow installed at user scope:"
echo "  CLI:    ${BIN_DIR}/review-diff, ${BIN_DIR}/cf"
echo "  Skills: grill, review, verify -> ~/.{agents,claude,codex}/skills/"
echo "  Rule:   ~/.claude/rules/codeflow-standards.md"
if ! command -v review-diff >/dev/null 2>&1; then
  echo "NOTE: Add ${BIN_DIR} to your PATH to run 'review-diff' directly."
fi
