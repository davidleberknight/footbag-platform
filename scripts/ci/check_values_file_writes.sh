#!/usr/bin/env bash
# Values-file write gate: no operator script writes a Terraform values file with
# a shell redirection. Every rewrite goes through tfvars_replace in
# scripts/lib/host-env-remote.sh.
#
# Why this exists. A values file is a link into the private operations checkout
# holding an environment's live settings. A redirection through the link
# truncates the live file before the new content arrives, so a run stopped in
# the middle leaves the operator with a values file cut short; the helper writes
# beside the real file and renames onto it, so either the old file or the whole
# new one is there afterwards. One way of writing it, held here, is what keeps a
# new script from bringing the truncating form back.
#
# What counts. A `>` or `>>` redirection whose target is one of the variables
# the scripts hold a values file's path in: TFVARS_PATH, TFVARS and VALUES_FILE,
# quoted or not, braced or not. A temporary or backup copy (TFVARS_TMP,
# VALUES_BACKUP and the like) is a different variable and is not matched.
# Comment lines are skipped.
#
# Scope is every shell script under scripts/, read from the working tree so a
# new file is checked before it is added. An empty scope fails rather than
# passes. Resolves its own root through git, so a test can run it inside a
# throwaway repository. Delegated from scripts/ci/assert_conventions.sh.
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

mapfile -t files < <(find scripts -type f \( -name '*.sh' -o -name '*.bash' \) 2>/dev/null | sort)
if (( ${#files[@]} == 0 )); then
  echo "FAIL: the values-file write scan matched no shell scripts at all. Refusing to report a" >&2
  echo "      pass for a scope that has shrunk to nothing." >&2
  exit 1
fi

hits="$(grep -nHE '>>?[[:space:]]*"?\$\{?(TFVARS_PATH|TFVARS|VALUES_FILE)\}?("|[[:space:]]|$|;|\))' "${files[@]}" \
  | grep -vE '^[^:]+:[0-9]+:[[:space:]]*#' || [[ $? == 1 ]])"
if [[ -n "$hits" ]]; then
  printf '%s\n' "$hits" >&2
  echo "FAIL: a values file is written with a redirection, which truncates the live file" >&2
  echo "      first. Pipe or redirect the complete new content into" >&2
  echo "      tfvars_replace \"\$TFVARS_PATH\" (scripts/lib/host-env-remote.sh) instead." >&2
  exit 1
fi
echo "values-file writes: every rewrite goes through tfvars_replace (${#files[@]} scripts scanned)"
