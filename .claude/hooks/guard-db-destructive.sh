#!/usr/bin/env bash
# Security gate: fails closed — any internal error (missing jq, bad input) exits 2,
# which blocks the tool call instead of letting it through.
trap 'exit 2' ERR
set -euo pipefail

INPUT="$(cat)"
COMMAND="$(printf '%s' "$INPUT" | jq -r '.tool_input.command // empty')"

[ -n "$COMMAND" ] || exit 0

# Gate EXECUTING the reset script, not merely naming its path as an argument to a
# read-only command (git log/cat/grep/wc read the file and must not prompt). Match
# only command position: start, or after a separator, optionally via a VAR= prefix
# or a bash/sh/env/source launcher.
if printf '%s' "$COMMAND" | grep -Eq '(^|[;&|`({]|&&|\|\|)[[:space:]]*([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*[[:space:]]+)*((bash|sh|source|\.|env)[[:space:]]+)?(\./)?scripts/reset-local-db\.sh([[:space:];&|)>`]|$)'; then
  jq -n --arg cmd "$COMMAND" '{
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      permissionDecisionReason: ("APPROVE DATABASE WRITE OR DELETE: " + $cmd + " wipes and rebuilds the local database. Approve only if losing its current data is intended.")
    }
  }'
  exit 0
fi

# Command position for rm and sqlite3, as for the reset script above: start or after
# a separator, past VAR= prefixes, a sudo/env/command/nohup launcher and a directory
# prefix, so a grep or git log that only names them is not judged as running them.
AT_CMD='(^|[;&|`({]|&&|\|\|)[[:space:]]*([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*[[:space:]]+)*((sudo|env|command|nohup)[[:space:]]+)*([^[:space:];&|]*/)?'

# A lone rm whose every path is in the session scratchpad deletes only a
# scratch copy; guard-rm.sh decides it. Spaces only, so a newline cannot
# carry a second command.
SCRATCH_RM='^ *rm( +-[A-Za-z]+)*( +/tmp/claude-[A-Za-z0-9._/-]*/scratchpad/[A-Za-z0-9._/-]+)+ *$'
if ! { [[ "$COMMAND" =~ $SCRATCH_RM ]] && [[ "$COMMAND" != *..* ]]; } \
  && printf '%s' "$COMMAND" | grep -Eq "${AT_CMD}rm[[:space:]].*(footbag\.db|\.db-wal|\.db-shm)"; then
  jq -n --arg cmd "$COMMAND" '{
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      permissionDecisionReason: ("APPROVE DATABASE WRITE OR DELETE: " + $cmd + " deletes a database file. Approve only if losing that data is intended.")
    }
  }'
  exit 0
fi

# Inline destructive SQL
if printf '%s' "$COMMAND" | grep -Eqi "${AT_CMD}sqlite3[[:space:]].*(DROP[[:space:]]+TABLE|DROP[[:space:]]+INDEX|DELETE[[:space:]]+FROM|TRUNCATE|ALTER[[:space:]]+TABLE.*DROP)"; then
  jq -n --arg cmd "$COMMAND" '{
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      permissionDecisionReason: ("APPROVE DATABASE WRITE OR DELETE: " + $cmd + " drops or deletes database rows or tables. Approve only if losing that data is intended.")
    }
  }'
  exit 0
fi

# Piped destructive SQL into sqlite3
if printf '%s' "$COMMAND" | grep -Eqi "(DROP[[:space:]]+TABLE|DROP[[:space:]]+INDEX|DELETE[[:space:]]+FROM|TRUNCATE|ALTER[[:space:]]+TABLE.*DROP).*[|][[:space:]]*([^[:space:];&|]*/)?sqlite3([[:space:]]|\$)|${AT_CMD}sqlite3[[:space:]].*<.*(DROP|DELETE|TRUNCATE|ALTER)"; then
  jq -n --arg cmd "$COMMAND" '{
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      permissionDecisionReason: ("APPROVE DATABASE WRITE OR DELETE: " + $cmd + " feeds SQL that drops or deletes into a database. Approve only if losing that data is intended.")
    }
  }'
  exit 0
fi

# Writable SQLite beyond the obvious destructive verbs: write DML/DDL, ATTACH, VACUUM INTO, or a
# write dot-command. The read-only approver auto-approves sqlite3 only when it is provably
# read-only (the -readonly flag or a file:...?mode=ro URI), so a non-readonly sqlite3 has no
# auto-allow; this guard makes that ask explicit rather than leaving it to chance. Ask, never
# silently allow.
if printf '%s' "$COMMAND" | grep -Eqi "${AT_CMD}sqlite3[[:space:]].*(INSERT[[:space:]]+INTO|UPDATE[[:space:]]+|REPLACE[[:space:]]+INTO|CREATE[[:space:]]+(TABLE|INDEX|VIEW|TRIGGER|VIRTUAL)|ALTER[[:space:]]+TABLE|ATTACH([[:space:]]+DATABASE)?[[:space:]]|VACUUM[[:space:]]+INTO|\.(read|import|restore|output|save|backup|clone|dump)[[:space:]])"; then
  jq -n --arg cmd "$COMMAND" '{
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      permissionDecisionReason: ("APPROVE DATABASE WRITE OR DELETE: " + $cmd + " changes a database (a write, ATTACH, VACUUM INTO or a write dot-command); a read uses sqlite3 -readonly. Approve only if changing that data is intended.")
    }
  }'
  exit 0
fi
