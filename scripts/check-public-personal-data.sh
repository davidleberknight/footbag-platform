#!/usr/bin/env bash
# check-public-personal-data.sh -- the closing personal-data checks over the
# public repository's current files, which gate launch (go-live gate GV3).
#
# Why this exists. The public repository never holds member personal data. Some
# did reach it before launch (an exploration tree with author addresses, an
# adjudications worklist, correction transcripts) and was removed from the
# current files; history was deliberately not rewritten. Launch proceeds only
# while the current files stay clean, and that is decided here by a read that
# prints what it found, not by someone remembering which greps to run.
#
# What it checks, over every file git tracks, as it stands in the working tree:
#   1. The removed artifacts stay removed: no tracked path under exploration/;
#      none matching legacy_data/freestyle_reconciliation/*adjudications*.csv;
#      none matching legacy_data/inputs/curated/tricks/red-correction*.txt,
#      red-corrections-*.txt or red-followup-*.md.
#   2. Every email address in a tracked text file is on a reserved placeholder
#      domain (example.com, example.org, example.net and their subdomains, or
#      any name under .example, .test, .invalid or .localhost), or is on the
#      list below, which is the single home of the accepted exceptions: the
#      platform's role and queue addresses and fixed test strings, the interim
#      sender, service and protocol names, and synthetic fixtures on domains
#      that are not reserved placeholders, accepted in any file; and synthetic
#      fixtures on real mail providers, public club contacts and addresses
#      published in public text, each kept to the file it is accepted in.
#
# What it cannot see: personal data that carries no email address and no path
# the list names. The pre-anonymization testimony text named by the gate has no
# path or pattern left to check.
#
# Usage:
#   bash scripts/check-public-personal-data.sh
#
# Exits 0 when every check passes, 1 when any finds something (each finding is
# listed in the closing report), and 2 on a usage error. Reads only.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

case "${1:-}" in
  '') ;;
  -h|--help) sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "ERROR: unknown argument '$1' (try --help)" >&2; exit 2 ;;
esac

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || cr_die "not inside a git checkout; nothing was checked"
cd "$ROOT"

# ── 1. The removed artifacts ──────────────────────────────────────────────────
REMOVED_PATTERNS=(
  'exploration/*'
  'legacy_data/freestyle_reconciliation/*adjudications*.csv'
  'legacy_data/inputs/curated/tricks/red-correction*.txt'
  'legacy_data/inputs/curated/tricks/red-corrections-*.txt'
  'legacy_data/inputs/curated/tricks/red-followup-*.md'
)
tracked="$(git ls-files)"
[[ -n "$tracked" ]] || cr_die "git lists no tracked files here; nothing was checked"
removed_hits=0
while IFS= read -r path; do
  for pattern in "${REMOVED_PATTERNS[@]}"; do
    # shellcheck disable=SC2053 # the pattern is a glob on purpose
    if [[ "$path" == $pattern ]]; then
      cr_error "a removed personal-data artifact is tracked again: ${path}"
      removed_hits=$((removed_hits + 1))
      break
    fi
  done
done <<<"$tracked"
if (( removed_hits == 0 )); then
  cr_proved "no tracked path matches a removed personal-data artifact (${#REMOVED_PATTERNS[@]} patterns)"
fi

# ── 2. Email addresses ────────────────────────────────────────────────────────
# Accepted anywhere: the address (lower case, glob) on the left. The platform's
# role and queue addresses and the fixed test strings beside them; the interim
# sender; service and protocol names; synthetic fixtures on domains that are
# not reserved placeholders.
ALLOWED_ANYWHERE=(
  'admin@footbag.org' 'administrator@footbag.org' 'announce@footbag.org' 'directors@footbag.org'
  'dmarc-reports@footbag.org' 'hostmaster@footbag.org' 'ifpa-treasurer@footbag.org'
  'noreply@footbag.org' 'ops-alert@footbag.org' 'postmaster@footbag.org' 'sanctioning@footbag.org'
  'webmaster@footbag.org'
  'queue-finance@footbag.org' 'queue-membership@footbag.org' 'queue-platform@footbag.org'
  'queue-sanctioning@footbag.org' 'queue-freestyle@footbag.org' 'queue-moderation@footbag.org'
  'xqueue-finance@footbag.org' 'queue-other@footbag.org' 'someone@footbag.org' 'nobody@footbag.org'
  'alice@footbag.org' 'b@footbag.org' 'brat@footbag.org' 'override@footbag.org' 'watch@footbag.org'
  'default@footbag.org' 'news@footbag.org' 'footbag@footbag.org' 'todo-noreply@footbag.org'
  'tops-alert@footbag.org'
  'noreply@footbaghalloffame.net' 'director@footbaghalloffame.net'
  '*@simulator.amazonses.com' '*@sns.amazonaws.com' '*-cert-v01@openssh.com'
  'git@github.com' 'git@gitlab.com' 'pass@www.youtube.com' 'queue-finance@footbag.org.evil.com'
  '*@x.com' 'a@b.com' '*@e.com'
)
# Accepted in one file only: "<address>|<path>", each a glob. Synthetic
# fixtures on real mail providers, public club contacts, and addresses in
# published text. Every domain here is written with one bracketed letter, so
# this list never spells a mailbox address itself and the scan of this file
# finds none of them.
ALLOWED_IN_FILE=(
  'someone@gmail.[c]om|legacy_data/tests/test_extract_clubs.py'
  'first.last98@hotmail.[c]om|legacy_data/tests/test_extract_clubs.py'
  'a@hotmail.[c]om|legacy_data/tests/test_extract_clubs.py'
  'info@[f]rankfurtfootbag.de|legacy_data/tests/test_extract_clubs.py'
  'info@[m]ilehigh.org|tests/integration/clubs-create.routes.test.ts'
  'x@[n]otfootbag.org|tests/integration/sesSenderCutover.script.test.ts'
  'job@[n]ag.cs.colorado.edu|src/content/jobsNotationArticle.ts'
  'julie@[f]ootbag.org|ifpa/ArticlesOfIncorporation.md'
  'brent@[f]ootbag.org|ifpa/ArticlesOfIncorporation.md'
  'procrastan8r@[f]ootbag.org|legacy_data/event_results/1163784775.txt'
)

placeholder_domain() {
  local d="$1"
  [[ "$d" =~ ^([a-z0-9-]+\.)*example\.(com|org|net)$ ]] && return 0
  [[ "$d" =~ \.(example|test|invalid|localhost)$ ]] && return 0
  return 1
}

accepted() {
  local addr="$1" path="$2" pat
  for pat in "${ALLOWED_ANYWHERE[@]}"; do
    # shellcheck disable=SC2053 # the pattern is a glob on purpose
    [[ "$addr" == $pat ]] && return 0
  done
  for pat in "${ALLOWED_IN_FILE[@]}"; do
    # shellcheck disable=SC2053 # the pattern is a glob on purpose
    [[ "$addr|$path" == $pat ]] && return 0
  done
  return 1
}

EMAIL_RE='[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}'
hits="$(git grep -I -n -o -E "$EMAIL_RE" || [[ $? == 1 ]])"
address_hits=0
seen=0
while IFS= read -r hit; do
  [[ -n "$hit" ]] || continue
  seen=$((seen + 1))
  path="${hit%%:*}"
  rest="${hit#*:}"
  line="${rest%%:*}"
  addr="${rest#*:}"
  addr="${addr,,}"
  placeholder_domain "${addr#*@}" && continue
  accepted "$addr" "$path" && continue
  cr_error "an email address not on the accepted list: ${path}:${line}: ${addr}"
  address_hits=$((address_hits + 1))
done <<<"$hits"
if (( address_hits == 0 )); then
  cr_proved "every email address in the tracked files (${seen} occurrences) is a placeholder or on the accepted list"
fi
cr_unproved "personal data carrying no email address and no removed path: no pattern here can see it"
cr_finish
