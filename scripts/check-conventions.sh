#!/usr/bin/env bash
# Validates branch names and commit messages against the repository conventions.
# See docs/git-workflow.md.
#
# Usage:
#   scripts/check-conventions.sh branch <branch-name>
#   scripts/check-conventions.sh message <branch-name> <message-file>
#   scripts/check-conventions.sh title <branch-name> "<pr title or commit header>"
#
# The branch decides the ticket a commit must reference: a branch named
# <type>/42-<slug> needs <type>(#42): ..., any other branch needs <type>(no-ticket): ...
set -euo pipefail

TYPES='feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert'
SLUG='[a-z0-9]+(-[a-z0-9]+)*'
MAX_HEADER=72

fail() {
  printf '✖ %s\n' "$1" >&2
  shift
  for line in "$@"; do printf '  %s\n' "$line" >&2; done
  exit 1
}

# Long-lived and tool-generated branches follow their own formats.
is_exempt_branch() {
  case $1 in
    main | dependabot/* | renovate/* | release-please--*) return 0 ;;
    *) return 1 ;;
  esac
}

check_branch() {
  local name=$1
  is_exempt_branch "$name" && return 0

  if [[ $name =~ ^fix/ ]]; then
    [[ $name =~ ^fix/[0-9]+-${SLUG}$ ]] && return 0
    fail "Branch '$name' is invalid." \
      "Fix branches must reference an issue: fix/<issue-number>-<slug>" \
      "Example: fix/42-null-worktree-path"
  fi

  [[ $name =~ ^(${TYPES})/([0-9]+-)?${SLUG}$ ]] && return 0
  fail "Branch '$name' is invalid." \
    "With a ticket:    <type>/<issue-number>-<slug>   e.g. feat/12-run-command" \
    "Without a ticket: <type>/<slug>                  e.g. docs/readme-typo" \
    "Types: ${TYPES//|/, }" \
    "Slug: lowercase letters, digits and single hyphens"
}

# Prints the scope a branch's commits must use: #<issue> or no-ticket.
expected_scope() {
  if [[ $1 =~ ^[a-z]+/([0-9]+)- ]]; then
    printf '#%s' "${BASH_REMATCH[1]}"
  else
    printf 'no-ticket'
  fi
}

check_header() {
  local branch=$1 header=$2

  # Messages git generates itself.
  [[ $header =~ ^(Merge|Revert\ \") ]] && return 0
  # Local autosquash markers; squash merges remove them before main.
  [[ $header =~ ^(fixup|squash|amend)!\  ]] && return 0

  ((${#header} <= MAX_HEADER)) ||
    fail "Header is ${#header} characters; keep it within ${MAX_HEADER}." "$header"

  if is_exempt_branch "$branch"; then
    [[ $header =~ ^(${TYPES})(\([^\)]+\))?!?:\ [^[:space:]] ]] && return 0
    fail "'$header' is not a Conventional Commit."
  fi

  local scope
  scope=$(expected_scope "$branch")

  [[ $header =~ ^(${TYPES})\(([^\)]*)\)!?:\ [^[:space:]].*$ ]] ||
    fail "'$header' is not a Conventional Commit with a ticket scope." \
      "Expected: <type>(${scope})<optional !>: <description>" \
      "Types: ${TYPES//|/, }" \
      "Example: feat(${scope}): add run command"

  [[ ${BASH_REMATCH[2]} == "$scope" ]] ||
    fail "'$header' has scope '${BASH_REMATCH[2]}', but branch '$branch' needs '${scope}'." \
      "Example: ${BASH_REMATCH[1]}(${scope}): ${header#*: }"
}

check_message_file() {
  local branch=$1 header
  # First line that is not a comment or blank is the header.
  header=$(grep -v '^#' "$2" | sed '/^[[:space:]]*$/d' | head -n 1 || true)
  [[ -n $header ]] || fail "Commit message is empty."
  check_header "$branch" "$header"
}

case ${1:-} in
  branch) check_branch "${2:?branch name required}" ;;
  message) check_message_file "${2:?branch name required}" "${3:?message file required}" ;;
  title) check_header "${2:?branch name required}" "${3:?title required}" ;;
  *) fail "Unknown command '${1:-}'." "Usage: $0 branch|message|title ..." ;;
esac
