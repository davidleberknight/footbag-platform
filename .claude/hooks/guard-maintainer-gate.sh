#!/usr/bin/env bash
# Security gate: fails closed — any internal error (missing jq, bad input) exits 2,
# which blocks the tool call instead of letting it through.
trap 'exit 2' ERR
set -euo pipefail

INPUT="$(cat)"
COMMAND="$(printf '%s' "$INPUT" | jq -r '.tool_input.command // empty')"
SESSION="$(printf '%s' "$INPUT" | jq -r '.session_id // "nosession"' | tr -cd 'A-Za-z0-9_-')"

[ -n "$COMMAND" ] || exit 0

. "$(dirname "${BASH_SOURCE[0]}")/lib/ask-human.sh" || exit 2

# Every Bash entry in permissions.ask stops its command at a prompt, and an ask rule
# carries no explanation of its own. A prompt that arrives unannounced, or that offers
# to save a rule for some trailing plumbing, tells the human nothing. Deny each distinct
# gated command once per session, and every time it is combined with other commands, so
# Claude says in its message what it runs, what it changes and why, and runs it on its
# own; the reissue asks with Claude's reason in the prompt, and the ask rule still
# prompts if this guard does not run. Modelled on guard-leading-cd.sh and
# guard-shell-loop.sh. Each entry below is copied verbatim from permissions.ask, which
# stays the floor; the harness self-check fails if one is missing there, or if a Bash
# ask entry is missing here.
GATED=(
  'Bash(gh issue create:*)'
  'Bash(aws:*)'
  'Bash(terraform:*)'
  'Bash(bash scripts/test-smoke.sh:*)'
  'Bash(npm run test:smoke*)'
  'Bash(./run_all_tests.sh*)'
  'Bash(bash run_all_tests.sh*)'
  'Bash(bash ./run_all_tests.sh*)'
  'Bash(npm run test:quick*)'
  'Bash(npm test*)'
  'Bash(npm run test:unit*)'
  'Bash(npm run test:integration*)'
  'Bash(npm run test:coverage*)'
  'Bash(npm run test:all*)'
  'Bash(npm run test:e2e)'
  'Bash(npm run test:e2e -- tests/e2e)'
  'Bash(npm run test:e2e -- tests/e2e/)'
  'Bash(npm run test:deployed*)'
  'Bash(npm run test:pentest*)'
  'Bash(npm run test:persona-crawl*)'
  'Bash(npx vitest run)'
  'Bash(npx vitest run tests)'
  'Bash(npx vitest run tests/)'
  'Bash(npx vitest run tests/unit)'
  'Bash(npx vitest run tests/unit/)'
  'Bash(npx vitest run tests/integration)'
  'Bash(npx vitest run tests/integration/)'
  'Bash(*run_dev.sh *--reset*)'
  'Bash(*run_dev.sh *--from-csv*)'
  'Bash(*run_dev.sh *--all-data*)'
  'Bash(bash deploy_to_aws.sh:*)'
  'Bash(./deploy_to_aws.sh:*)'
  'Bash(chmod -R:*)'
  'Bash(chown -R:*)'
  'Bash(chgrp -R:*)'
  'Bash(mv:*)'
  'Bash(cp -f:*)'
  'Bash(cp --force:*)'
  'Bash(ln -sf:*)'
  'Bash(ln -f:*)'
  'Bash(truncate:*)'
  'Bash(apt-get install*)'
  'Bash(apt-get remove*)'
  'Bash(apt-get purge*)'
  'Bash(apt-get update*)'
  'Bash(apt-get upgrade*)'
  'Bash(apt-get autoremove*)'
  'Bash(apt install*)'
  'Bash(apt remove*)'
  'Bash(apt purge*)'
  'Bash(dpkg -i:*)'
  'Bash(dpkg -r:*)'
  'Bash(dpkg --remove:*)'
  'Bash(pip install*)'
  'Bash(pip uninstall*)'
  'Bash(pipx install*)'
  'Bash(pipx uninstall*)'
  'Bash(npm install*)'
  'Bash(npm uninstall*)'
  'Bash(npm ci*)'
  'Bash(npm update*)'
  'Bash(gem install*)'
  'Bash(gem uninstall*)'
  'Bash(cargo install*)'
  'Bash(cargo uninstall*)'
  'Bash(go install*)'
  'Bash(brew install*)'
  'Bash(brew uninstall*)'
  'Bash(brew upgrade*)'
  'Bash(systemctl start*)'
  'Bash(systemctl stop*)'
  'Bash(systemctl restart*)'
  'Bash(systemctl reload*)'
  'Bash(systemctl enable*)'
  'Bash(systemctl disable*)'
  'Bash(systemctl mask*)'
  'Bash(systemctl unmask*)'
  'Bash(systemctl daemon-reload*)'
  'Bash(docker compose up*)'
  'Bash(docker compose down*)'
  'Bash(docker compose restart*)'
  'Bash(docker compose stop*)'
  'Bash(docker compose rm*)'
  'Bash(docker compose build*)'
  'Bash(docker compose pull*)'
)

# Whether a permission rule matches a command, as Claude Code matches it: `*` is any
# text, and a trailing `:*` is the prefix alone or followed by a space and anything.
# Bash's own pattern test, because this runs for every rule on every command and a
# process each would cost seconds. $body stays unquoted so its `*` is a wildcard.
rule_match() {
  local body="${1#Bash(}"
  body="${body%)}"
  if [ "${body%':*'}" != "$body" ]; then
    body="${body%':*'}"
    [[ "$2" == $body || "$2" == $body[[:space:]]* ]]
  else
    [[ "$2" == $body ]]
  fi
}

# Split at the shell separators Claude Code splits at (; & | and newlines), outside
# quotes, so a quoted `a|b` argument is not mistaken for a pipe.
SEGMENTS=()
seg='' q=''
for (( i = 0; i < ${#COMMAND}; i++ )); do
  ch="${COMMAND:i:1}"
  if [ -n "$q" ]; then
    [ "$ch" = "$q" ] && q=''
    seg+="$ch"
  elif [ "$ch" = "'" ] || [ "$ch" = '"' ]; then
    q="$ch"; seg+="$ch"
  elif [[ "$ch" == [\;\&\|$'\n'] ]]; then
    # `2>&1` and `>&2` are redirects, not separators.
    if [ "$ch" = '&' ] && [[ "$seg" == *'>' ]]; then seg+="$ch"; continue; fi
    SEGMENTS+=("$seg"); seg=''
  else
    seg+="$ch"
  fi
done
SEGMENTS+=("$seg")

parts=0 hit='' hit_seg=''
for seg in "${SEGMENTS[@]}"; do
  # Drop leading blanks and VAR=value assignments, output redirects and trailing
  # blanks, none of which a rule sees, so an exact rule matches the bare command.
  seg="$(printf '%s' "$seg" | sed -E \
    -e 's/^[[:space:]]*(([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*)[[:space:]]+)*//' \
    -e 's/[[:space:]]+[0-9]*>{1,2}(&[0-9]+|[[:space:]]*[^[:space:]&]+)//g' \
    -e 's/[[:space:]]+$//')"
  [ -n "${seg//[[:space:]]/}" ] || continue
  parts=$((parts + 1))
  if [ -z "$hit" ]; then
    for rule in "${GATED[@]}"; do
      if rule_match "$rule" "$seg"; then hit="$rule"; hit_seg="$seg"; break; fi
    done
  fi
done

[ -n "$hit" ] || exit 0

# The mark is the gated command itself, as the rule sees it, so each distinct command is
# explained once rather than only the first command a rule matches in a session.
MARKS="${TMPDIR:-/tmp}/claude-maintainer-gate/$SESSION"
mkdir -p "$MARKS"
MARK="$MARKS/$(printf '%s' "$hit_seg" | sha1sum | cut -c1-16)"

deny() {
  jq -n --arg reason "$1" '{
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: $reason
    }
  }'
}

WHY="it is on the ask list, so it will stop at a permission prompt, which shows your Bash description as the reason"
SAY="Say in your message the exact command, what it changes, and why now, write the Bash description as that why, then reissue it on its own; it will prompt."
if [ "$hit" = 'Bash(aws:*)' ]; then
  SAY="For a read, use bash .claude/bin/aws-read.sh <service> <operation> [options] instead: it runs the reads on its list without a prompt, and can be piped. For any other call: $SAY"
fi

if [ "$parts" -gt 1 ]; then
  : > "$MARK"
  deny "PERMISSION GATE: ${hit} must run as its own Bash call, with no &&, ;, | or trailing echo, grep or head, so the prompt and any rule it offers to save name this command and nothing else ($WHY). A redirect into the scratchpad is fine; read the log afterwards with Read or Grep. $SAY"
  exit 0
fi

if [ ! -e "$MARK" ]; then
  : > "$MARK"
  deny "PERMISSION GATE: ${hit} matches this command, and $WHY. $SAY"
  exit 0
fi

# What each family of gated commands does. Another guard may ask about the same command,
# and either prompt may be the one shown, so this one says as much.
case "$hit" in
  *'gh issue create'*) what="This files a new issue on GitHub." ;;
  *deploy_to_aws*) what="This runs the deploy script, which deploys the site to staging or production unless it is a dry run." ;;
  'Bash(aws:'*|'Bash(terraform:'*) what="This can reach or change AWS." ;;
  *smoke*|*test:deployed*) what="This runs checks against live staging or production services." ;;
  *run_dev.sh*) what="This names a run_dev.sh mode that wipes and rebuilds the local database." ;;
  *run_all_tests*|*test:quick*) what="This runs the full test gate, which can load this machine heavily. With --staging it also reaches the staging site and AWS." ;;
  *'npm test'*|*'npm run test'*|*vitest*) what="This runs a large set of tests, which can load this machine heavily." ;;
  *chmod*|*chown*|*chgrp*) what="This changes the permissions or owner of a whole folder." ;;
  'Bash(mv:'*|*'cp -'*|*'ln -'*|*truncate*) what="This moves, overwrites or empties files." ;;
  *systemctl*) what="This starts, stops or reconfigures a service on this host." ;;
  *'docker compose'*) what="This starts, stops or rebuilds Docker Compose containers." ;;
  *apt*|*dpkg*|*pip*|*npm*|*gem*|*cargo*|*'go install'*|*brew*) what="This installs, updates or removes software packages." ;;
  *) what="This command is on your ask list." ;;
esac
ask_with_reason "APPROVE A COMMAND ON YOUR ASK LIST" "$what Approve only if you want it to run now."
