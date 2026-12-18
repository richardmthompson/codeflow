#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_DIR="${HOME}/.local/bin"
RULES_SRC="${REPO_ROOT}/plugin/rules/coding-standards.md"
CODEX_AGENTS="${HOME}/.codex/AGENTS.md"
FENCE_START="<!-- codeflow:start -->"
FENCE_END="<!-- codeflow:end -->"
TMP_FILE=""
trap '[ -n "$TMP_FILE" ] && rm -f "$TMP_FILE"' EXIT

install_link() {
  local src="$1" target="$2"
  if [ -e "$target" ] && [ ! -L "$target" ]; then
    echo "ERROR: Refusing to overwrite existing non-symlink file: $target" >&2
    exit 1
  fi
  ln -sfn "$src" "$target"
}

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

validate_fences() {
  local file="$1"
  CODEFLOW_START="$FENCE_START" CODEFLOW_END="$FENCE_END" awk '
    BEGIN { s = ENVIRON["CODEFLOW_START"]; e = ENVIRON["CODEFLOW_END"] }
    $0 == s { sc++; if (in_block) bad=1; in_block=1 }
    $0 == e { ec++; if (!in_block) bad=1; in_block=0 }
    END {
      if (bad || in_block || sc != ec || sc > 1) exit 1
      print sc + 0
    }
  ' "$file"
}

emit_fenced() {
  printf '%s\n' "$FENCE_START"
  cat <<EOF
# Codeflow (Pull On Demand)
When editing code, CI/workflows, or opening PRs, read \`$1\` (skills: \`/grill\`, \`/review\`, \`/verify\`). Skip for non-coding, design, or general sessions.
EOF
  printf '%s\n' "$FENCE_END"
}

upsert_fenced_block() {
  local file="$1" src="$2" count
  if [ -L "$file" ]; then
    echo "ERROR: Refusing to modify symlink: $file" >&2
    exit 1
  fi
  if [ -e "$file" ]; then
    if ! count="$(validate_fences "$file")"; then
      echo "ERROR: Malformed codeflow fence markers in $file" >&2
      exit 1
    fi
  else
    count=0
  fi

  TMP_FILE="$(mktemp "${file}.tmp.XXXXXX")"
  if [ ! -e "$file" ] || [ ! -s "$file" ]; then
    emit_fenced "$src" > "$TMP_FILE"
  elif [ "$count" -eq 0 ]; then
    awk '{ print }' "$file" > "$TMP_FILE"
    printf '\n' >> "$TMP_FILE"
    emit_fenced "$src" >> "$TMP_FILE"
  else
    CODEFLOW_START="$FENCE_START" awk 'BEGIN { s = ENVIRON["CODEFLOW_START"] } $0 == s { exit } { print }' "$file" > "$TMP_FILE"
    emit_fenced "$src" >> "$TMP_FILE"
    CODEFLOW_END="$FENCE_END" awk 'BEGIN { e = ENVIRON["CODEFLOW_END"] } seen { print } $0 == e { seen = 1 }' "$file" >> "$TMP_FILE"
  fi
  mv "$TMP_FILE" "$file"
  TMP_FILE=""
}

remove_fenced_block() {
  local file="$1" count rc=0
  [ -e "$file" ] || return 0
  if [ -L "$file" ]; then
    echo "Skipping symlink (not owned by codeflow): $file" >&2
    return 0
  fi
  if ! count="$(validate_fences "$file")"; then
    echo "ERROR: Malformed codeflow fence markers in $file" >&2
    exit 1
  fi
  [ "$count" -eq 0 ] && return 0

  TMP_FILE="$(mktemp "${file}.tmp.XXXXXX")"
  CODEFLOW_START="$FENCE_START" CODEFLOW_END="$FENCE_END" awk '
    BEGIN { s = ENVIRON["CODEFLOW_START"]; e = ENVIRON["CODEFLOW_END"]; n = 0 }
    { lines[++n] = $0; if ($0 == s) st = n; if ($0 == e) en = n }
    END {
      before_end = st - 1
      after_start = en + 1
      if (before_end >= 1 && lines[before_end] == "" && (after_start > n || lines[after_start] == "")) {
        before_end--
      } else if (before_end == 0 && after_start <= n && lines[after_start] == "") {
        after_start++
      }
      has_content = 0
      for (i = 1; i <= before_end; i++) {
        print lines[i]
        if (lines[i] ~ /[^[:space:]]/) has_content = 1
      }
      for (i = after_start; i <= n; i++) {
        print lines[i]
        if (lines[i] ~ /[^[:space:]]/) has_content = 1
      }
      if (!has_content) exit 42
    }
  ' "$file" > "$TMP_FILE" || rc=$?

  if [ "$rc" -eq 42 ]; then
    rm -f "$TMP_FILE" "$file"
    TMP_FILE=""
  elif [ "$rc" -eq 0 ]; then
    mv "$TMP_FILE" "$file"
    TMP_FILE=""
  else
    exit "$rc"
  fi
}

if [ "${1:-}" = "--uninstall" ]; then
  remove_link "${BIN_DIR}/review-diff"
  remove_link "${BIN_DIR}/cf"
  remove_link "${HOME}/.claude/rules/codeflow-standards.md"
  remove_link "${HOME}/.gemini/config/rules/codeflow-standards.md"
  remove_fenced_block "$CODEX_AGENTS"
  for skill in grill review verify; do
    remove_link "${HOME}/.agents/skills/${skill}"
    remove_link "${HOME}/.claude/skills/${skill}"
    remove_link "${HOME}/.codex/skills/${skill}"
    remove_link "${HOME}/.gemini/config/skills/${skill}"
  done
  echo "codeflow uninstalled from user scope."
  exit 0
fi

mkdir -p "$BIN_DIR" \
  "${HOME}/.agents/skills" \
  "${HOME}/.claude/skills" \
  "${HOME}/.claude/rules" \
  "${HOME}/.gemini/config/rules" \
  "${HOME}/.gemini/config/skills" \
  "${HOME}/.codex/skills"

# 1. CLI binaries
chmod +x "${REPO_ROOT}/bin/review-diff.ts" "${REPO_ROOT}/runner/cli.ts"
install_link "${REPO_ROOT}/bin/review-diff.ts" "${BIN_DIR}/review-diff"
install_link "${REPO_ROOT}/runner/cli.ts" "${BIN_DIR}/cf"

# 2. User-scope skills (Claude Code, Codex, Antigravity App/CLI/IDE)
for skill in grill review verify; do
  src="${REPO_ROOT}/plugin/skills/${skill}"
  install_link "$src" "${HOME}/.agents/skills/${skill}"
  install_link "$src" "${HOME}/.claude/skills/${skill}"
  install_link "$src" "${HOME}/.codex/skills/${skill}"
  install_link "$src" "${HOME}/.gemini/config/skills/${skill}"
done

# 3. User-scope coding standards rule (Claude Code, Antigravity, Codex)
install_link "$RULES_SRC" "${HOME}/.claude/rules/codeflow-standards.md"
install_link "$RULES_SRC" "${HOME}/.gemini/config/rules/codeflow-standards.md"
upsert_fenced_block "$CODEX_AGENTS" "$RULES_SRC"

echo "codeflow installed at user scope:"
echo "  CLI:    ${BIN_DIR}/review-diff, ${BIN_DIR}/cf"
echo "  Skills: grill, review, verify -> ~/.{agents,claude,codex}/skills/ and ~/.gemini/config/skills/"
echo "  Rules:  ~/.claude/rules/codeflow-standards.md, ~/.gemini/config/rules/codeflow-standards.md, ~/.codex/AGENTS.md (fenced)"
if ! command -v review-diff >/dev/null 2>&1; then
  echo "NOTE: Add ${BIN_DIR} to your PATH to run 'review-diff' directly."
fi
