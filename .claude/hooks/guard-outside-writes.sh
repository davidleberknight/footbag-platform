#!/usr/bin/env bash
# PreToolUse guard (Bash, Edit, Write, NotebookEdit): deny a command or a file
# edit that writes outside the project. Allowed: this repository, the companion
# checkouts its root links reach, ~/footbag-project-dev, the session scratchpad
# and /dev/null. A file edit may also reach Claude's own plan and memory files.
# Redirects are guard-readonly-bash.sh's. A script's own writes are not
# visible here: scripts/ci/check_home_paths.sh covers those. A command that
# cannot be parsed is left to the normal permission flow.
set -uo pipefail
INPUT="$(cat)"
COMMAND="$(jq -r '.tool_input.command // empty' <<<"$INPUT")" || exit 2
FILE="$(jq -r '.tool_input.file_path // .tool_input.notebook_path // empty' <<<"$INPUT")" || exit 2
[ -n "$COMMAND$FILE" ] || exit 0
PROJ="${CLAUDE_PROJECT_DIR:-$(cd "$(dirname "$0")/../.." && pwd)}"
BAD="$(python3 -I - "$PROJ" "$COMMAND" "$FILE" <<'PY'
import os, re, shlex, sys
proj, cmd = os.path.realpath(sys.argv[1]), sys.argv[2]
home = os.path.expanduser('~')
roots = [proj, os.path.join(home, 'footbag-project-dev')]
for link in ('footbag_private_repo', 'footbag_dev_tester_repo'):
    if os.path.exists(os.path.join(proj, link)):
        roots.append(os.path.realpath(os.path.join(proj, link)))
ALL = {'mkdir', 'touch', 'tee'}
LAST = {'cp', 'ln', 'install', 'rsync'}

def outside(path):
    path = path.replace('${HOME}', home).replace('$HOME', home)
    path = os.path.realpath(os.path.join(proj, os.path.expanduser(path)))
    if path == '/dev/null' or re.match(r'/tmp/claude-[^/]+/.*scratchpad(/|$)', path):
        return False
    return not any(path == r or path.startswith(r + '/') for r in roots)

if sys.argv[3]:
    own = os.path.realpath(sys.argv[3])
    claude = re.escape(os.path.realpath(os.path.join(home, '.claude')))
    if outside(own) and not re.match(claude + r'/(plans|projects/[^/]+/memory)/', own):
        print(sys.argv[3])
    sys.exit(0)

lexer = shlex.shlex(cmd, posix=True, punctuation_chars=';|&()<>\n')
lexer.whitespace, lexer.whitespace_split, lexer.commenters = ' \t', True, ''
try:
    tokens = list(lexer)
except ValueError:
    sys.exit(0)
segments, words, skip = [], [], False
for tok in tokens + [';']:
    if tok and set(tok) <= set(';|&()\n'):
        segments.append(words); words, skip = [], False
    elif tok and set(tok) <= set('<>&'):
        if words and words[-1].isdigit(): words.pop()
        skip = True
    elif skip:
        skip = False
    else:
        words.append(tok)
for words in segments:
    while words and (re.match(r'\w+=', words[0]) or words[0] in ('sudo', 'env', 'command')):
        words = words[1:]
    if not words: continue
    head, args = os.path.basename(words[0]), words[1:]
    names = [a for a in args if not a.startswith('-')]
    if head in ALL: targets = names
    elif head in LAST:
        targets = names[-1:] if len(names) > 1 else []
        for i, a in enumerate(args):
            if a == '-t' and head != 'rsync' and i + 1 < len(args): targets = [args[i + 1]]
            if a.startswith('--target-directory='): targets = [a.split('=', 1)[1]]
    else: continue
    for t in targets:
        if outside(t):
            print(t); sys.exit(0)
PY
)" || exit 2
[ -n "$BAD" ] || exit 0
jq -n --arg p "$BAD" '{hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: "deny",
  permissionDecisionReason: ("HARD BLOCK: " + $p + " is outside the project. Temporary files go in the session scratchpad. What a developer downloads and keeps, and any file a script must keep, goes in ~/footbag-project-dev (scripts write there through scripts/lib/project-folder.sh). Any other place is the maintainer'"'"'s decision: ask, naming the exact path.")}}'
