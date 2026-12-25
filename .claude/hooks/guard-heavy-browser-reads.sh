#!/usr/bin/env bash
# Refuses a browser screenshot, one taken through browser_run_code_unsafe included, and the full
# network log, and names the light tool to use instead, unless the human asked for it. Only words
# the human typed count, never Claude's or a subagent's task: of their last three messages, the
# newest that names the thing decides, and a "no", "not" or "without" before it refuses. A request
# falls through to the ask rule in settings.json. Fails closed: an internal error blocks the call.
trap 'exit 2' ERR
set -euo pipefail

INPUT="$(cat)"
TOOL="$(printf '%s' "$INPUT" | jq -r '.tool_name // empty')"
NAME='screen ?shots?|browser-qa'
USE='read the page with browser_snapshot, and settle a layout doubt by measuring it: npm run style -- url PATH --as PERSONA'
case "$TOOL" in
  *_network_requests)
    NAME='network (requests?|log|traffic)'
    USE='browser_console_messages reports failed requests' ;;
  *_run_code_unsafe)
    SHOT="$(printf '%s' "$INPUT" | jq -r '.tool_input | has("filename") or (tostring | test("screenshot"; "i"))')"
    if [ "$SHOT" = false ]; then exit 0; fi ;;
esac

# A subagent's transcript holds no human message; its session's file does.
TP="$(printf '%s' "$INPUT" | jq -r '.transcript_path // empty')"
case "$TP" in */subagents/*) TP="${TP%%/subagents/*}.jsonl" ;; esac

ASKED=false
if [ -r "$TP" ]; then
  ASKED="$({ grep -E '"kind":"human"|"operation":"enqueue"' "$TP" || true; } | jq -Rrn --arg n "$NAME" '
    [ inputs | fromjson?
      | if .type == "user" and .origin.kind == "human" and (.isMeta | not) then .message.content
        elif .type == "attachment" and .attachment.origin.kind == "human" then .attachment.prompt
        elif .type == "queue-operation" and ((.content | type) == "string")
          and (.content | test("^\\s*<") | not) then .content
        else empty end
      | if type == "array" then map(.text? // empty) | join(" ") else . end
      | strings ]
    | reduce .[] as $m ([]; if .[-1] == $m then . else . + [$m] end)
    | .[-3:] | map(select(test($n; "i"))) | last // ""
    | test($n; "i") and (test("\\b(no|not|never|without|stop|cannot|(do|did|does|need|should|must|ca|wo)n[\u0027\u2019]?t)\\b[^.,;\\n]{0,50}(" + $n + ")"; "i") | not)')"
fi
if [ "$ASKED" = true ]; then exit 0; fi

jq -n --arg use "$USE" '{hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: "deny",
  permissionDecisionReason: ("HEAVY BROWSER READ: this runs only when the human asks for it in their own words, and they have not. Do not ask them for it. Instead: " + $use + ".")}}'
