#!/usr/bin/env bash
# verify-test-personas.sh
#
# Verify that the canonical persona catalog actually landed on a deployed
# Lightsail host via the ./deploy_to_aws.sh --seed-test-personas pipeline.
# Read-only; queries the staging DB inside the web container via better-sqlite3
# readonly mode.
#
# Emits a single JSON line on stdout with shape:
#   {"personasSeeded":N,"auditRowsSeeded":N,"tierGrantsSeeded":N,
#    "passwordHashesArgon2":N}
# All diagnostics go to stderr; stdout carries the JSON line only so a caller
# (the persona smoke spec) can parse without filtering chrome.
#
# Marker semantics (set by src/testkit/personaFactory.ts seedPersona):
#   - members.id LIKE 'member_persona_%'                 one row per persona (all tiers)
#   - audit_entries.action_type = 'testkit.persona_seed'     one row per persona that
#                                                        finished signup (none about a
#                                                        prospective member)
#   - member_tier_grants.reason_code =                   one row per tier1+ persona
#       'dev_persona_seed.tier_grant'                    (tier0 personas have no grant)
# Re-running the seed skips existing slugs, so auditRowsSeeded equals
# onboardedPersonasSeeded (no duplicate rows on replay).
#
# Password handling: the remote query needs sudo (docker compose exec), and
# this script must run non-interactively (the smoke suite invokes it with no
# terminal). The sudo password comes from line 1 of the credential file the
# shared rule selects, which is the file holding the sudo password of whatever
# account the alias connects as. It travels only as the first line of the ssh
# stdin stream into `sudo -k -S -p ""`, the same wire pattern the deploy scripts
# use: never on any process's argv, never echoed, never logged.
#
# Usage:
#   scripts/verify-test-personas.sh --target staging
#
# Staging is the only accepted target: the deploy refuses to seed personas
# anywhere else, so there is nothing to verify on production.
#
# Invoked from: tests/smoke/test-personas.smoke.test.ts.
# Standalone use is also supported: pipe stdout to `jq` to inspect.

set -euo pipefail

TARGET=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET="${2:-}"
      shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; }
      ;;
    *)
      echo "ERROR: unknown argument '$1'" >&2
      exit 2
      ;;
  esac
done

# shellcheck source=lib/host-env-remote.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/host-env-remote.sh"
require_target "$TARGET" staging || exit 2
SSH_ALIAS="footbag-$TARGET"

# Resolve the credential file exactly as the deploy wrapper does, through the
# one shared rule: the account the alias connects as picks the pair, the
# environment picks the file within it, and nothing else is read in its place.
# Building the path here from $HOME would be a second copy of the rule, and a
# second copy is what lets a dev-and-tester's run read the shared account's
# password and fail at sudo on the host.
require_operator_credential "$SSH_ALIAS" "$TARGET" || exit 1
# `read` reports failure on a last line with no line break after it, though it
# has read the line, so what it read decides rather than its status.
IFS= read -r SUDO_PASS < "$OPERATOR_CREDENTIAL_FILE" || true
if [[ -z "$SUDO_PASS" ]]; then
  echo "ERROR: the first line of ${OPERATOR_CREDENTIAL_DISPLAY} is empty; expected the host sudo password." >&2
  exit 1
fi
require_host_ssh_opts || exit 1
require_host_is "$SSH_ALIAS" "$TARGET" || exit 1

echo "Querying persona-seed state on $SSH_ALIAS." >&2

# One ssh round trip: the password is the first line of the stream (consumed
# by sudo -S; printf is a bash builtin, so no argv exposure), the remote body
# follows on the same stream. The body runs as root, captures the in-container
# node output, and marks the JSON line with a sentinel prefix so the local
# side can separate it from any docker/compose chrome. The heredoc is quoted:
# nothing in the body expands locally.
out="$(
  {
    printf '%s\n' "$SUDO_PASS"
    cat <<'REMOTE_BASH'
set -euo pipefail
# The compose files come from the live install, which is what the running service
# was started from, rather than from a release staging tree: that tree sits in
# whichever account last deployed, so naming one account's home locks every other
# operator out, and the next deploy deletes and rebuilds it.
json="$(docker compose --env-file /srv/footbag/env \
  -f /srv/footbag/docker/docker-compose.yml \
  -f /srv/footbag/docker/docker-compose.prod.yml \
  exec -T web node <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
// The catalog personas only. The finance persona also seeds a world of fake
// paying members under the same id prefix, there so the finance pages show
// figures: nobody signs in as them, so they hold the placeholder hash, and the
// persona seed writes no audit row about them. Counting them reports every one
// as a stale-hash persona and a missing audit row on a correctly seeded host.
const CATALOG =
  "id LIKE 'member_persona_%' AND substr(id, 1, 24) <> 'member_persona_fin_demo_'";
const members = db.prepare(
  "SELECT id, slug, password_hash, is_system, personal_data_purged_at FROM members WHERE " + CATALOG
).all();
const ae = db.prepare(
  "SELECT COUNT(*) c FROM audit_entries WHERE action_type='testkit.persona_seed'"
).get().c;
// The seed writes its audit row only for a persona that has finished signing
// up (all three signup steps completed): the audit log holds no row about a
// prospective member.
const onboarded = db.prepare(
  "SELECT COUNT(*) c FROM members m WHERE " + CATALOG + " AND (" +
  "SELECT COUNT(*) FROM member_onboarding_tasks t WHERE t.member_id = m.id AND t.state = 'completed'" +
  " AND t.task_type IN ('personal_details','legacy_claim','club_affiliations')) = 3"
).get().c;
const tg = db.prepare(
  "SELECT COUNT(*) c FROM member_tier_grants WHERE reason_code='dev_persona_seed.tier_grant'"
).get().c;
let a2 = 0;
let credentialless = 0;
const stale = [];
for (const r of members) {
  // The members credential CHECK admits three row shapes and only the live one
  // holds a password: a purged row and the system row carry none, by
  // constraint. The deceased persona reaches the purged shape because the
  // deceased scrub clears its credentials, which is the scrub working rather
  // than a seed that failed. So an absent hash on those rows is the correct
  // state, and counting it as stale asserts the opposite of the design and can
  // never pass. Reading absent as stale is the same mistake that once made a
  // seed run abort partway through the catalog.
  const expectsCredentials = r.is_system === 0 && r.personal_data_purged_at === null;
  if (!expectsCredentials) { credentialless++; continue; }
  const h = r.password_hash || '';
  if (h.startsWith('$argon2id$')) { a2++; }
  // Slugs are synthetic test-data identifiers, safe to report; the hash prefix
  // (never the hash) names the scheme so a stale row is diagnosable at a glance.
  else { stale.push({ slug: r.slug, hashPrefix: h ? h.slice(0, 10) : (r.password_hash === null ? 'NULL' : 'EMPTY') }); }
}
console.log(JSON.stringify({
  personasSeeded: members.length,
  personasExpectingCredentials: members.length - credentialless,
  onboardedPersonasSeeded: onboarded,
  auditRowsSeeded: ae,
  tierGrantsSeeded: tg,
  passwordHashesArgon2: a2,
  staleHashSlugs: stale,
}));
JS
)"
printf 'PERSONA_JSON:%s\n' "$json"
REMOTE_BASH
  } | ssh "${HOST_SSH_OPTS[@]}" "$SSH_ALIAS" 'sudo -k -S -p "" bash'
)"

# Chrome (anything unmarked) to stderr; the sentinel-marked JSON line to stdout.
printf '%s\n' "$out" | grep -v '^PERSONA_JSON:' >&2 || true
json_line="$(printf '%s\n' "$out" | grep '^PERSONA_JSON:' | tail -1 | sed 's/^PERSONA_JSON://')"

# Warn loudly when any persona carries a pre-argon2id hash. The most common
# cause is that no deploy has run the seed step (which re-hashes stale rows in
# place) since the heal landed: the smoke only queries staging, it never
# re-seeds. A `[{` after the key means the array has at least one entry.
if [[ "$json_line" == *'"staleHashSlugs":[{'* ]]; then
  {
    echo ""
    echo "WARNING: one or more personas carry a pre-argon2id password hash."
    echo "  These heal automatically, but only when the seed step runs — deploy staging"
    echo "  with --seed-test-personas (the smoke alone only queries, it never re-seeds)."
    echo "  If a named persona is not in the current canonical catalog, it is an orphan"
    echo "  the in-place heal cannot reach; use the delete-and-reseed persona refresh."
    echo ""
  } >&2
fi

printf '%s\n' "$json_line"
