#!/usr/bin/env bash
# Home-folder gate: a script names a place in the home folder only when the
# maintainer has approved that place.
#
# Why this exists. What a developer downloads and keeps, and any file a script
# must keep on the computer, belongs in ~/footbag-project-dev, where the person
# knows to look and what to delete. A
# script that picks its own folder is not visible to a permission rule or a
# hook, which see the command that starts it and never what it writes, so the
# place is caught here, when the script is written.
#
# What it reads. The code lines of every shell, TypeScript, JavaScript and Python
# file under scripts/, legacy_data/ and freestyle/, plus the repository-root
# shell scripts. A path counts when it is spelled from ~, $HOME, an XDG base
# folder, homedir() or Path.home(). An escaped \$HOME is a remote host's home and
# does not count. It cannot tell a read from a write, and it cannot follow a path
# built from another variable or passed in as a flag.
#
# The list. scripts/ci/home-paths-allowlist.txt holds one approved place per
# line: the place, the one file it is approved for or * for all, and the reason,
# separated by " | ". A new line is the maintainer's decision. A line nothing
# uses fails until it is deleted. An empty scope fails rather than passes.
# Resolves its own root through git, so a test can run it inside a throwaway
# repository. Delegated from scripts/ci/assert_conventions.sh.
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

python3 - <<'PY'
import ast, os, re, sys

LIST = 'scripts/ci/home-paths-allowlist.txt'
PRUNE = {'.venv', '__pycache__', 'node_modules', 'legacy_mirror', 'out'}
EXTENSIONS = ('.sh', '.ts', '.mjs', '.js', '.py')
# The hook fixtures name home paths as data, to prove the guards refuse them, and
# this gate names them in its own messages.
EXEMPT = {'scripts/ci/test_hooks.sh', 'scripts/ci/check_home_paths.sh'}
XDG = {'CACHE': '.cache', 'CONFIG': '.config', 'DATA': '.local/share', 'STATE': '.local/state'}

files = sorted(n for n in os.listdir('.') if n.endswith('.sh') and os.path.isfile(n))
for top in ('scripts', 'legacy_data', 'freestyle'):
    for dirpath, dirnames, filenames in os.walk(top):
        # A Python environment, whatever its folder is called, is installed code.
        dirnames[:] = sorted(n for n in dirnames if n not in PRUNE
                             and not os.path.isfile(os.path.join(dirpath, n, 'pyvenv.cfg')))
        files += [os.path.join(dirpath, n) for n in sorted(filenames) if n.endswith(EXTENSIONS)]
files = [f for f in files if f not in EXEMPT]
if not files:
    print('FAIL: the home-folder scan matched no scripts at all. Refusing to report a pass', file=sys.stderr)
    print('      for a scope that has shrunk to nothing.', file=sys.stderr)
    sys.exit(1)

XDG_VAR = re.compile(r'\$\{XDG_(CACHE|CONFIG|DATA|STATE)_HOME(?::?-[^{}]*(?:\{[^{}]*\}[^{}]*)*)?\}|\$XDG_(CACHE|CONFIG|DATA|STATE)_HOME\b')
SHELL = re.compile(r'(?<![\w\\/.~])(?:~|\$\{HOME\}|\$HOME)"?/((?:\$\{[^}]*\}|[^\s"\'`;|&()<>,:\\}])+)')
JOINED = re.compile(r'(?:homedir\(\)|Path\.home\(\))((?:\s*[,/]\s*[\'"][^\'"]+[\'"])+)')
PART = re.compile(r'[\'"]([^\'"]+)[\'"]')


def places(line):
    line = XDG_VAR.sub(lambda m: '~/' + XDG[m.group(1) or m.group(2)], line)
    for m in SHELL.finditer(line):
        yield m.group(1).rstrip('/.])')
    for m in JOINED.finditer(line):
        yield '/'.join(PART.findall(m.group(1)))


def docstring_lines(text):
    """The lines of a Python file that are only documentation, as a comment is."""
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return set()
    return {n for node in ast.walk(tree)
            if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant)
            and isinstance(node.value.value, str)
            for n in range(node.lineno, node.end_lineno + 1)}


entries, problems = [], 0
if os.path.isfile(LIST):
    with open(LIST, encoding='utf-8') as fh:
        for number, raw in enumerate(fh, 1):
            if not raw.strip() or raw.lstrip().startswith('#'):
                continue
            parts = [p.strip() for p in raw.split(' | ')]
            if len(parts) != 3 or not parts[0].startswith('~/') or not all(parts):
                print(f'{LIST}:{number}: FAIL: a line is "~/place | file or * | reason".', file=sys.stderr)
                problems += 1
                continue
            entries.append((parts[0][2:].rstrip('/'), parts[1], number))
used = set()

for path in files:
    with open(path, encoding='utf-8', errors='replace') as fh:
        text = fh.read()
    prose = docstring_lines(text) if path.endswith('.py') else set()
    for number, line in enumerate(text.splitlines(), 1):
        if number in prose or line.lstrip().startswith(('#', '//', '*', '/*')):
            continue
        for place in places(line):
            hits = [e for e in entries
                    if e[1] in ('*', path) and (place == e[0] or place.startswith(e[0] + '/'))]
            used.update(hits)
            if not hits:
                print(f'{path}:{number}: FAIL: names ~/{place}, which is not an approved place. A file a '
                      'script keeps on the computer goes in ~/footbag-project-dev, through '
                      f'scripts/lib/project-folder.sh. Any other place needs a line in {LIST}, which is '
                      "the maintainer's decision: ask, naming the exact path.", file=sys.stderr)
                problems += 1

for entry in entries:
    if entry not in used:
        print(f'{LIST}:{entry[2]}: FAIL: nothing uses ~/{entry[0]} for {entry[1]}; delete its line.', file=sys.stderr)
        problems += 1

if problems:
    print(f'home-folder places: {problems} problem(s).', file=sys.stderr)
    sys.exit(1)
print(f'home-folder places: {len(files)} files read, {len(entries)} approved places.')
PY
