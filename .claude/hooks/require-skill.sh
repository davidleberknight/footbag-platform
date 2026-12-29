#!/usr/bin/env bash
# In the main conversation, refuses a harness edit, a test edit or a page visit until the
# skill that governs it has loaded, because a written instruction to load it can be skipped.
# PostToolUse on Skill marks a skill that did load; PreToolUse checks the mark. A subagent is
# exempt: its task names its own procedure. Marks outlive a compaction, which re-attaches
# loaded skills. A process check, not a security gate: it stays silent on an internal error.
set -uo pipefail
INPUT="$(cat)"
field() { jq -r "$1 // empty" <<<"$INPUT" 2>/dev/null; }

SID="$(field .session_id)"
if [ -z "$SID" ] || [ -n "$(field .agent_id)" ]; then exit 0; fi
DIR="$(field .scratchpad_dir)"
DIR="${DIR:-${TMPDIR:-/tmp}}"
MARKS="$DIR/.skills-loaded-$SID"
TOOL="$(field .tool_name)"
if [ "$(field .hook_event_name)" = PostToolUse ]; then
  if [ "$TOOL" = Skill ]; then mkdir -p "$MARKS/$(field .tool_input.skill)" 2>/dev/null; fi
  exit 0
fi

if [ "$TOOL" = mcp__playwright__browser_navigate ]; then
  NEED=page-check
else
  FILE="$(field '.tool_input.file_path // .tool_input.notebook_path')"
  PROJ="${CLAUDE_PROJECT_DIR:-$(field .cwd)}"
  # Windows sends backslashes.
  FILE="${FILE//\\//}"
  PROJ="${PROJ//\\//}"
  REL="${FILE#"$PROJ"/}"
  REL="${REL#.claude/worktrees/*/}"
  case "$REL" in
    /*|footbag_private_repo/*|footbag_dev_tester_repo/*|tests/probes/*) exit 0 ;;
    tests/*) NEED=write-tests ;;
    .claude/*|CLAUDE.md|*/CLAUDE.md) NEED=update-claude-harness ;;
    *) exit 0 ;;
  esac
fi

# With nowhere to keep a mark, a refusal would repeat forever.
if [ -d "$MARKS/$NEED" ] || ! mkdir -p "$MARKS" 2>/dev/null || [ ! -w "$MARKS" ]; then exit 0; fi
jq -n --arg s "$NEED" '{hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: "deny",
  permissionDecisionReason: ("HARD BLOCK: load the " + $s + " skill with the Skill tool, in a message of its own, follow it, then make this call again if it still fits.")}}'
