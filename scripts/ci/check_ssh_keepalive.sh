#!/usr/bin/env bash
# SSH keepalive gate: every ssh option list in an operator script that sets
# ServerAliveInterval also sets ServerAliveCountMax, on the same line.
#
# Why this exists. A keepalive interval with no count leaves ssh's default of
# three missed answers, which with a long interval holds a dead session open for
# minutes while a privileged step waits on it. The deploys use one pair,
# interval 15 and count 4, so a dropped link ends a session within a minute; a
# script that sets the interval alone quietly keeps the slow form.
#
# What counts. A line, outside a comment, naming ServerAliveInterval= without
# ServerAliveCountMax= on the same line.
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
  echo "FAIL: the ssh keepalive scan matched no shell scripts at all. Refusing to report a" >&2
  echo "      pass for a scope that has shrunk to nothing." >&2
  exit 1
fi

# This file names the option in its own pattern, so it is left out.
hits="$(grep -nH 'ServerAliveInterval=' "${files[@]}" \
  | grep -v '^scripts/ci/check_ssh_keepalive\.sh:' \
  | grep -vE '^[^:]+:[0-9]+:[[:space:]]*#' \
  | grep -v 'ServerAliveCountMax=' || [[ $? == 1 ]])"
if [[ -n "$hits" ]]; then
  printf '%s\n' "$hits" >&2
  echo "FAIL: an ssh keepalive interval set without a count. Use the deploys' pair:" >&2
  echo "      -o \"ServerAliveInterval=15\" -o \"ServerAliveCountMax=4\"" >&2
  exit 1
fi
echo "ssh keepalive: every interval carries its count (${#files[@]} scripts scanned)"
