# Sourced by the Bash guards that put a command to the human; never run by itself.
#
# ask_human <LABEL> <WHAT>: refuse the command the first time it is tried in a session,
# then ask. A phone shows Claude's message above the prompt and folds the prompt itself
# away, so the refusal makes Claude explain the command in its message first. It marks
# the exact command, in the folder guard-maintainer-gate.sh keeps its own marks in. When
# the mark cannot be written it asks at once, since a refusal would repeat forever.
#
# ask_with_reason <LABEL> <WHAT>: print the decision that asks, worded for a reader who
# sees only the prompt, perhaps cut short on a phone. Three lines: Claude's reason,
# the guard's own label with what the command does, the command. The plain-English
# reason comes first because the human reads it first; it is marked as Claude's words
# because it is only a claim, and the guard's line follows it.
#
# The reason is the Bash call's own `description`. Without one the call goes back to
# Claude, so no guard here asks with no reason. It is put on one line, stripped of
# double quotes and cut short, so it cannot push the rest out of sight or pass for the
# guard's own line. The first cut comes before the clean-up, whose cost grows steeply
# with length: a guard that runs out of time blocks the call, and the human gets no
# prompt.
#
# Needs INPUT (the event) and COMMAND, which every guard has already read. Each step
# exits 2 on failure, the code that blocks the call, because the calling guard's ERR
# trap does not reach inside a function.
ask_human() {
  local session marks mark
  session="$(printf '%s' "$INPUT" | jq -r '.session_id // "nosession"' | tr -cd 'A-Za-z0-9_-')" || exit 2
  marks="${TMPDIR:-/tmp}/claude-maintainer-gate/$session"
  mark="$marks/$(printf '%s' "$COMMAND" | sha1sum | cut -c1-16)" || exit 2
  if [ ! -e "$mark" ] && mkdir -p "$marks" 2>/dev/null && { : > "$mark"; } 2>/dev/null; then
    jq -n --arg label "$1" --arg what "$2" '{
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: ("EXPLAIN FIRST: this command needs human approval (" + $label + "). " + $what + " On a phone the human sees only your message until they open the prompt, so say in your message, as the last text before the call and in plain English, what this does, what it affects and why now. Then reissue the same command with that why as its Bash description; it will prompt, unless another guard also refuses it; then follow that guard.")
      }
    }' || exit 2
    return 0
  fi
  ask_with_reason "$1" "$2"
}

ask_with_reason() {
  local label="$1" what="$2" why
  why="$(printf '%s' "$INPUT" | jq -r '
    (.tool_input.description // "") | tostring | .[0:1000]
    | gsub("[[:cntrl:][:space:]]+"; " ") | gsub("\\p{Cf}"; "")
    | gsub("[\u115f\u1160\u2800\u3164\uffa0]"; "") | gsub("[\"“”„‟″＂«»❝❞〝〞״]"; "`")
    | gsub("^ +| +$"; "")
    | if test("[\\p{L}\\p{N}]") | not then "" elif length > 200 then .[0:200] + "..." else . end')" || exit 2
  if [ -z "$why" ]; then
    jq -n --arg label "$label" '{
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: ("NO REASON GIVEN: this command needs human approval (" + $label + "), and the prompt shows the Bash description as the reason. Reissue it with a description that says in plain English what it does and why it is needed now.")
      }
    }' || exit 2
    return 0
  fi
  jq -n --arg label "$label" --arg why "$why" --arg what "$what" --arg cmd "$COMMAND" '
    {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      permissionDecisionReason: ("Why, in the words of Claude: \"" + $why + "\"\n" + $label + ": " + $what + "\nCommand: " + $cmd)
    }
  }' || exit 2
}
