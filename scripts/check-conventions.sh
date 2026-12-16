#!/usr/bin/env bash
# Validates branch names, commit messages and pull requests against the
# repository conventions. See docs/git-workflow.md.
#
# Usage:
#   scripts/check-conventions.sh branch <branch-name>
#   scripts/check-conventions.sh message <message-file>
#   scripts/check-conventions.sh title "<pr title or commit header>"
#   scripts/check-conventions.sh ticket <branch-name> <pr-body-file> "<comma-separated labels>"
set -euo pipefail

TYPES='feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert'
SLUG='[a-z0-9]+(-[a-z0-9]+)*'
MAX_HEADER=72
NO_TICKET_LABEL='no-ticket'
# GitHub's closing keywords, plus Refs for linking without closing.
TICKET_KEYWORDS='close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved|refs'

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

check_header() {
  local header=$1

  # Messages git generates itself.
  [[ $header =~ ^(Merge|Revert\ \") ]] && return 0
  # Local autosquash markers; squash merges remove them before main.
  [[ $header =~ ^(fixup|squash|amend)!\  ]] && return 0

  [[ $header =~ ^(${TYPES})(\([a-z0-9._/-]+\))?!?:\ [^[:space:]].*$ ]] ||
    fail "'$header' is not a Conventional Commit." \
      "Expected: <type>(<optional scope>)<optional !>: <description>" \
      "Types: ${TYPES//|/, }" \
      "Example: feat(cli): add run command"

  ((${#header} <= MAX_HEADER)) ||
    fail "Header is ${#header} characters; keep it within ${MAX_HEADER}." "$header"
}

check_message_file() {
  local header
  # First line that is not a comment or blank is the header.
  header=$(grep -v '^#' "$1" | sed '/^[[:space:]]*$/d' | head -n 1 || true)
  [[ -n $header ]] || fail "Commit message is empty."
  check_header "$header"
}

# A branch named <type>/<n>-<slug> needs "Closes #<n>" (or Fixes, Resolves,
# Refs) in the PR body. Any other branch needs the no-ticket label.
check_ticket() {
  local branch=$1 body_file=$2 labels=",${3},"
  is_exempt_branch "$branch" && return 0

  if [[ $branch =~ ^[a-z]+/([0-9]+)- ]]; then
    local issue=${BASH_REMATCH[1]}
    grep -Eiq "(^|[^[:alnum:]])(${TICKET_KEYWORDS}):?[[:space:]]+#${issue}([^0-9]|$)" "$body_file" &&
      return 0
    fail "Branch '$branch' is for issue #${issue}, but the PR body does not reference it." \
      "Add a line to the PR description: Closes #${issue}" \
      "Use Refs #${issue} if the PR should not close the issue."
  fi

  [[ $labels == *",${NO_TICKET_LABEL},"* ]] && return 0
  fail "Branch '$branch' has no issue number." \
    "If there is a ticket, rename the branch to <type>/<issue-number>-<slug>." \
    "If there is none, add the '${NO_TICKET_LABEL}' label to the PR."
}

case ${1:-} in
  branch) check_branch "${2:?branch name required}" ;;
  message) check_message_file "${2:?message file required}" ;;
  title) check_header "${2:?title required}" ;;
  ticket) check_ticket "${2:?branch name required}" "${3:?body file required}" "${4-}" ;;
  *) fail "Unknown command '${1:-}'." "Usage: $0 branch|message|title|ticket ..." ;;
esac
