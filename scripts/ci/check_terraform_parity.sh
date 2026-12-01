#!/usr/bin/env bash
# check_terraform_parity.sh
#
# Staging and production stay at parity: every divergence between the two
# Terraform trees is either removed or asserted, with its reason, in the tree
# that lacks the thing. Staging is where every change is rehearsed before
# production meets it, so an unasserted difference is a change production will
# meet unrehearsed, or a production safeguard staging never had to prove.
#
# What is compared, in terraform/staging and terraform/production:
#
#   - resources, by type and name;
#   - the rule ids of every S3 replication configuration;
#   - the Sid of every policy statement, in HCL or JSON form, which is how a
#     grant added to one tree's copy of a shared policy shows (the SES send
#     grant production's runtime role carries is one).
#
# Each item present in one tree only must be named on an assertion line in the
# other tree, a comment of its own:
#
#   # Parity: production only: <type>.<name>, <type>.*, rule <id>, Sid <sid>
#
# in the staging tree ("staging only" in the production tree), beside the
# comment that says why and how the production-only behaviour is proved.
# `<type>.*` covers every one-sided resource of that type. An assertion naming
# something that is not one-sided is refused too, so the lines cannot outlive
# the divergence they describe.
#
# A block both trees declare (resource, data source, variable, output, check,
# module, or one locals key) must also match attribute for attribute, after
# comments and whitespace are set aside. Each legitimate difference is named on
# a line of its own, in either tree, with its reason:
#
#   # Parity: differs: <block> <attribute>: <reason>
#
# <block> is <type>.<name> for a resource (<type>.* for every resource of a
# type), or data.<type>.<name>, variable.<name>, output.<name>, check.<name>,
# module.<name>, local.<name>; a nested block is the attribute named by its
# type and labels (lifecycle, dynamic.port_info). A line naming a pair that does
# not differ is refused too.
#
# Three named checks besides (go-live gate OR18's checklist):
#
#   - every provider's default_tags carries one Project value, the same in
#     both trees;
#   - both trees publish the transactional and bulk SES configuration-set
#     parameters;
#   - a production metric filter keyed on a log message ($.msg) counts a
#     message the application logs at warn or error, since production drops
#     anything quieter, unless the filter's block or the comment above it says
#     "# Below production log level:" and why.
#
# Comments are read only for the assertion lines and that marker; every other
# match runs on the text with comments removed, so a comment describing a
# resource cannot stand in for it.
#
# Resolves its own root through git, so a test can stand up a throwaway
# repository holding two small trees and run this inside it. Delegated from
# scripts/ci/assert_conventions.sh.
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"

for tree in staging production; do
  if [[ ! -d "${ROOT}/terraform/${tree}" ]]; then
    echo "[terraform-parity] FAIL: terraform/${tree} is missing" >&2
    exit 1
  fi
done

python3 -I - "$ROOT" <<'PY'
import os
import re
import sys

root = sys.argv[1]
TREES = ("staging", "production")
OTHER = {"staging": "production", "production": "staging"}


HEREDOC = re.compile(r"<<-?([A-Za-z_][A-Za-z0-9_]*)[ \t]*\n")


def strip_comments(text):
    """Blank every comment (#, //, /* */) outside strings and heredocs,
    keeping newlines so line numbers survive."""
    out = []
    i, n = 0, len(text)
    heredoc = None
    while i < n:
        if heredoc is not None:
            end = text.find("\n", i)
            line = text[i:] if end == -1 else text[i:end]
            out.append(line)
            if line.strip() == heredoc:
                heredoc = None
            if end == -1:
                break
            out.append("\n")
            i = end + 1
            continue
        c = text[i]
        if c == '"':
            j = i + 1
            while j < n and text[j] != '"':
                j += 2 if text[j] == "\\" else 1
            out.append(text[i:j + 1])
            i = j + 1
            continue
        m = HEREDOC.match(text, i)
        if m:
            heredoc = m.group(1)
            out.append(m.group(0))
            i = m.end()
            continue
        if c == "#" or text.startswith("//", i):
            j = text.find("\n", i)
            j = n if j == -1 else j
            out.append(" " * (j - i))
            i = j
            continue
        if text.startswith("/*", i):
            j = text.find("*/", i + 2)
            j = n if j == -1 else j + 2
            out.append(re.sub(r"[^\n]", " ", text[i:j]))
            i = j
            continue
        out.append(c)
        i += 1
    return "".join(out)


def block_end(text, start):
    """Index just past the brace block that opens at or after start."""
    i = text.index("{", start)
    depth = 0
    n = len(text)
    while i < n:
        c = text[i]
        if c == '"':
            i += 1
            while i < n and text[i] != '"':
                i += 2 if text[i] == "\\" else 1
        elif c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    return n


RESOURCE = re.compile(r'^[ \t]*resource[ \t]+"([^"]+)"[ \t]+"([^"]+)"', re.M)
SID = re.compile(r'\b[Ss]id\s*=\s*"([^"]+)"|"Sid"\s*:\s*"([^"]+)"')
MARKER = re.compile(r'^[ \t]*#[ \t]*Parity:[ \t]*(production|staging) only:[ \t]*(.+?)[ \t]*$', re.M)

trees = {}
for tree in TREES:
    tdir = os.path.join(root, "terraform", tree)
    files = sorted(f for f in os.listdir(tdir) if f.endswith(".tf"))
    raw = {f: open(os.path.join(tdir, f), encoding="utf-8").read() for f in files}
    clean = {f: strip_comments(t) for f, t in raw.items()}
    trees[tree] = {"raw": raw, "clean": clean}

violations = []
items = {}
for tree, t in trees.items():
    resources, rules, sids = set(), set(), set()
    for f, text in t["clean"].items():
        for m in RESOURCE.finditer(text):
            rtype, name = m.group(1), m.group(2)
            resources.add(f"{rtype}.{name}")
            if rtype == "aws_s3_bucket_replication_configuration":
                body = text[m.end():block_end(text, m.end())]
                rules.update(re.findall(r'\bid\s*=\s*"([^"]+)"', body))
        for m in SID.finditer(text):
            sids.add(m.group(1) or m.group(2))
    items[tree] = (
        {("resource", r) for r in resources}
        | {("rule", r) for r in rules}
        | {("Sid", s) for s in sids}
    )

markers = {}
for tree, t in trees.items():
    lines = []
    for f, text in t["raw"].items():
        for m in MARKER.finditer(text):
            lineno = text.count("\n", 0, m.start()) + 1
            where = f"terraform/{tree}/{f}:{lineno}"
            if m.group(1) != OTHER[tree]:
                violations.append(f"{where}: a parity line in the {tree} tree asserts what {OTHER[tree]} alone has, so it says '{OTHER[tree]} only', not '{m.group(1)} only'")
                continue
            for item in (x.strip() for x in m.group(2).split(",")):
                if item:
                    lines.append((where, item))
    markers[tree] = lines


def covers(item, kind_name):
    kind, name = kind_name
    if item.startswith("rule "):
        return kind == "rule" and name == item[5:].strip()
    if item.startswith("Sid "):
        return kind == "Sid" and name == item[4:].strip()
    if kind != "resource":
        return False
    if item.endswith(".*"):
        return name.split(".", 1)[0] == item[:-2]
    return name == item


summary = []
for tree in TREES:
    other = OTHER[tree]
    one_sided = items[other] - items[tree]
    asserted = markers[tree]
    for kind_name in sorted(one_sided):
        if not any(covers(item, kind_name) for _, item in asserted):
            kind, name = kind_name
            label = name if kind == "resource" else f"{kind} {name}"
            violations.append(f"{label} is in terraform/{other} and not in terraform/{tree}, and no '# Parity: {other} only:' line in terraform/{tree} names it")
    for where, item in asserted:
        if not any(covers(item, kn) for kn in one_sided):
            violations.append(f"{where}: the parity line names '{item}', which is not something terraform/{other} has and terraform/{tree} lacks")
    summary.append(f"{len(one_sided)} {other}-only items asserted in {tree}")

# default_tags: one Project value, the same in both trees.
projects = {}
for tree, t in trees.items():
    values = set()
    for text in t["clean"].values():
        for m in re.finditer(r"\bdefault_tags\b", text):
            body = text[m.end():block_end(text, m.end())]
            values.update(re.findall(r'\bProject\s*=\s*"([^"]*)"', body))
    if not values:
        violations.append(f"terraform/{tree}: no provider's default_tags carries a Project value")
    projects[tree] = values
if all(projects.values()):
    every = projects["staging"] | projects["production"]
    if len(every) != 1:
        violations.append(f"default_tags Project differs: staging {sorted(projects['staging'])}, production {sorted(projects['production'])}")

# The two SES configuration-set parameters, published by both trees.
for tree, t in trees.items():
    text = "".join(t["clean"].values())
    for kind in ("transactional", "bulk"):
        if not re.search(r'"\$\{local\.ssm_prefix\}/app/ses_configuration_set_' + kind + r'"', text) \
                and f"/app/ses_configuration_set_{kind}\"" not in text:
            violations.append(f"terraform/{tree}: no parameter publishes the {kind} SES configuration set (app/ses_configuration_set_{kind})")

# Production metric filters keyed on a log message: logged at warn or error.
src = os.path.join(root, "src")
sources = []
for dirpath, _, files in os.walk(src):
    for f in files:
        if f.endswith(".ts"):
            sources.append(open(os.path.join(dirpath, f), encoding="utf-8").read())
alltext = "\n".join(sources)
prod = trees["production"]
for f, text in prod["clean"].items():
    raw = prod["raw"][f]
    for m in RESOURCE.finditer(text):
        if m.group(1) != "aws_cloudwatch_log_metric_filter":
            continue
        end = block_end(text, m.end())
        msg = re.search(r'\$\.msg\s*=\s*\\"([^"\\]+)\\"', text[m.end():end])
        if not msg:
            continue
        key = msg.group(1)
        logged = re.search(r"logger\.(?:warn|error)\(\s*['\"]" + re.escape(key) + r"['\"]", alltext)
        if logged:
            continue
        # The block itself, and the comment block above it (blank lines
        # between that comment and the resource allowed).
        above = raw[:m.start()].split("\n")
        lead = []
        started = False
        for line in reversed(above):
            if line.strip().startswith("#"):
                lead.append(line)
                started = True
            elif line.strip() == "" and not started:
                continue
            else:
                break
        if "# Below production log level:" in raw[m.start():end] or any("# Below production log level:" in l for l in lead):
            continue
        lineno = text.count("\n", 0, m.start()) + 1
        violations.append(f"terraform/production/{f}:{lineno}: the metric filter {m.group(2)} counts '{key}', which nothing in src logs at warn or error; production drops quieter lines, so the metric starves. Log it at warn, or say '# Below production log level:' and why")

# Block bodies. A block both trees declare (resource, data source, variable,
# output, check, module, or one locals key) matches attribute for attribute,
# after comments and whitespace are set aside. A nested block counts as one
# attribute, named by its type and labels (dynamic.port_info), and repeated
# nested blocks are compared as the list they form. Each legitimate difference
# is named on a line of its own, in either tree:
#
#   # Parity: differs: <block> <attribute>: <reason>
#
# where <block> is <type>.<name> for a resource (<type>.* for every resource
# of a type), data.<type>.<name>, variable.<name>, output.<name>,
# check.<name>, module.<name> or local.<name>. A line naming a pair that does
# not differ is refused, so the lines cannot outlive the difference.
def skip_string(text, i):
    n = len(text)
    i += 1
    while i < n and text[i] != '"':
        if text[i] == "\\":
            i += 2
            continue
        if text.startswith("${", i) or text.startswith("%{", i):
            i = skip_brackets(text, i + 1)
            continue
        i += 1
    return i + 1


def skip_heredoc(text, m):
    tag = m.group(1)
    i = m.end()
    while True:
        end = text.find("\n", i)
        line = text[i:] if end == -1 else text[i:end]
        if line.strip() == tag or end == -1:
            return len(text) if end == -1 else end
        i = end + 1


PAIRS = {"{": "}", "[": "]", "(": ")"}


def skip_brackets(text, i):
    stack = [PAIRS[text[i]]]
    i += 1
    n = len(text)
    while i < n and stack:
        c = text[i]
        if c == '"':
            i = skip_string(text, i)
            continue
        m = HEREDOC.match(text, i)
        if m:
            i = skip_heredoc(text, m)
            continue
        if c in PAIRS:
            stack.append(PAIRS[c])
        elif c == stack[-1]:
            stack.pop()
        i += 1
    return i


IDENT = re.compile(r'[A-Za-z_][A-Za-z0-9_-]*')
LABEL = re.compile(r'[ \t]*(?:"([^"]*)"|([A-Za-z_][A-Za-z0-9_-]*))')


def norm(s):
    return re.sub(r"\s+", " ", s).strip()


def entries(body):
    """The top-level attributes and nested blocks of a block body, in order."""
    out = []
    i, n = 0, len(body)
    while i < n:
        m = IDENT.match(body, i)
        if not m:
            i += 1
            continue
        name = m.group(0)
        k = m.end()
        while k < n and body[k] in " \t":
            k += 1
        if k < n and body[k] == "=" and not body.startswith("==", k):
            v = start = k + 1
            while v < n and body[v] != "\n":
                c = body[v]
                if c == '"':
                    v = skip_string(body, v)
                    continue
                hm = HEREDOC.match(body, v)
                if hm:
                    v = skip_heredoc(body, hm)
                    continue
                if c in PAIRS:
                    v = skip_brackets(body, v)
                    continue
                v += 1
            out.append((name, norm(body[start:v])))
            i = v
            continue
        labels = []
        while k < n and body[k] != "{":
            lm = LABEL.match(body, k)
            if not lm or lm.end() == k:
                break
            labels.append(lm.group(1) if lm.group(1) is not None else lm.group(2))
            k = lm.end()
            while k < n and body[k] in " \t":
                k += 1
        if k < n and body[k] == "{":
            e = skip_brackets(body, k)
            out.append((".".join([name] + labels), norm(body[k + 1:e - 1])))
            i = e
            continue
        i = m.end()
    return out


TOP = re.compile(r'^(resource|data|variable|output|check|module|locals)((?:[ \t]+"[^"]*")*)[ \t]*\{', re.M)
DIFFERS = re.compile(r'^[ \t]*#[ \t]*Parity:[ \t]*differs:[ \t]*(.*?)[ \t]*$', re.M)
DIFFERS_ITEM = re.compile(r'^(\S+)[ \t]+(\S+?):[ \t]*(\S.*)$')


def top_blocks(t):
    found = {}
    for f, text in t["clean"].items():
        for m in TOP.finditer(text):
            kind = m.group(1)
            labels = re.findall(r'"([^"]*)"', m.group(2))
            body = text[m.end():skip_brackets(text, m.end() - 1) - 1]
            if kind == "locals":
                for key, value in entries(body):
                    found[f"local.{key}"] = [("value", value)]
                continue
            prefix = "" if kind == "resource" else f"{kind}."
            found[prefix + ".".join(labels)] = entries(body)
    return found


# A one-sided replication rule or policy statement is asserted by its own line
# above, so it is set aside here rather than reported a second time as a body
# difference; whatever else differs in the same rule list or policy still shows.
one_sided_rules = {name for kind, name in items["staging"] ^ items["production"] if kind == "rule"}
one_sided_sids = {name for kind, name in items["staging"] ^ items["production"] if kind == "Sid"}


def enclosing_object(text, pos):
    """The span of the innermost brace pair around pos, or None."""
    stack = []
    i = 0
    while i < pos:
        c = text[i]
        if c == '"' and not text.startswith('"Sid"', i):
            i = skip_string(text, i)
            continue
        if c == "{":
            stack.append(i)
        elif c == "}" and stack:
            stack.pop()
        i += 1
    if not stack:
        return None
    start = stack[-1]
    return start, skip_brackets(text, start)


def set_aside(value):
    for sid in one_sided_sids:
        while True:
            m = re.search(r'\b[Ss]id\s*=\s*"' + re.escape(sid) + r'"|"Sid"\s*:\s*"' + re.escape(sid) + r'"', value)
            if not m:
                break
            span = enclosing_object(value, m.start())
            if span is None:
                break
            value = value[:span[0]] + value[span[1]:]
    # The environment's own name is the one designed variation: each tree
    # spells it in literals, so it is set aside on both sides alike.
    value = re.sub(r"\b(?:staging|production)\b", "<environment>", value)
    value = re.sub(r"\s*([\[\](){},])\s*", r"\1", value)
    value = re.sub(r",+", ",", value)
    value = re.sub(r"([\[(]),", r"\1", value)
    value = re.sub(r",([\])])", r"\1", value)
    return norm(value)


bodies = {tree: top_blocks(t) for tree, t in trees.items()}
differing_pairs = set()
for block in set(bodies["staging"]) & set(bodies["production"]):
    grouped = {}
    for tree in TREES:
        g = {}
        for attr, value in bodies[tree][block]:
            if attr == "rule" and any(re.search(r'\bid\s*=\s*"' + re.escape(r) + r'"', value) for r in one_sided_rules):
                continue
            g.setdefault(attr, []).append(set_aside(value))
        grouped[tree] = g
    for attr in set(grouped["staging"]) | set(grouped["production"]):
        if grouped["staging"].get(attr) != grouped["production"].get(attr):
            differing_pairs.add((block, attr))

differs_markers = []
for tree, t in trees.items():
    for f, text in t["raw"].items():
        for m in DIFFERS.finditer(text):
            where = f"terraform/{tree}/{f}:{text.count(chr(10), 0, m.start()) + 1}"
            item = DIFFERS_ITEM.match(m.group(1))
            if not item:
                violations.append(f"{where}: a parity differs line reads '# Parity: differs: <block> <attribute>: <reason>', with a reason")
                continue
            differs_markers.append((where, item.group(1), item.group(2)))


def differs_covers(block, attr, pair):
    if attr != pair[1]:
        return False
    if block.endswith(".*") and "." not in block[:-2]:
        return pair[0].split(".", 1)[0] == block[:-2] and "." in pair[0] and not pair[0].startswith(("data.", "variable.", "output.", "check.", "module.", "local."))
    return pair[0] == block


for block, attr in sorted(differing_pairs):
    if not any(differs_covers(b, a, (block, attr)) for _, b, a in differs_markers):
        violations.append(f"{block} {attr} differs between terraform/staging and terraform/production, and no '# Parity: differs: {block} {attr}: <reason>' line names it")
for where, b, a in differs_markers:
    if not any(differs_covers(b, a, pair) for pair in differing_pairs):
        violations.append(f"{where}: the parity differs line names '{b} {a}', which does not differ between the trees")
summary.append(f"{len(differing_pairs)} attribute differences asserted")

if violations:
    print("[terraform-parity] FAIL:", file=sys.stderr)
    for v in violations:
        print(f"  - {v}", file=sys.stderr)
    sys.exit(1)
print(f"[terraform-parity] pass ({'; '.join(summary)})")
PY
