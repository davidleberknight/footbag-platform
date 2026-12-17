#!/usr/bin/env bash
# Remote half of install-host-credentials.sh. Never run directly: it expects
# the variable assignments its wrapper emits ahead of this body on the same
# stdin stream, and it runs as root because the wrapper pipes it into sudo.
#
# Installs the source-profile access key and the runtime profile that let the
# application reach AWS. The chain is deliberate: the long-lived key can do
# exactly one thing, assume the runtime role, and everything the application
# actually does happens under short-lived credentials from that role.
#
# The credential files stay root-owned and readable only by a dedicated group
# the containers join; the containers run unprivileged and do not own them.
#
# A new key that does not prove within a minute is taken back off the host: the
# two files it replaced are put back and the report names the key left in
# force, so a failed install never leaves the host on a key that does not work
# where one that did was in place.
#
# However the half ends, its last line on stdout says which key the host's
# files hold, so the caller knows whether the key it sent is in service there:
#
#   ---FOOTBAG-KEY-IN-FORCE--- NONE      nothing was installed
#   ---FOOTBAG-KEY-IN-FORCE--- NEW       the new key is in the host's files
#   ---FOOTBAG-KEY-IN-FORCE--- PREVIOUS  the files the host held before are back
#
# NEW holds from the moment the files are written until they are restored, so
# a run that stops anywhere in between, or whose restore does not complete,
# never tells the caller the new key is off the host.
#
# The logs-publisher profile is deliberately NOT written here: the deploy owns
# that stanza and appends it itself, so two writers can never disagree.
#
# The caller sends scripts/lib/closing-report-remote.sh on the same stream just
# ahead of this body. Every problem met here is marked with crr_error or
# crr_warn so it lands in the caller's closing report; crr_finish ends the run,
# non-zero when any was an error. The half keeps its own traps, because the
# caller's library is not on this host and the staged secret has to be
# shredded on an interrupt too.

set -euo pipefail

: "${AKID:?remote half requires AKID}"
: "${SAK:?remote half requires SAK}"
: "${ACCOUNT_ID:?remote half requires ACCOUNT_ID}"
: "${TARGET_ENV:?remote half requires TARGET_ENV}"
: "${AWS_REGION_VAL:?remote half requires AWS_REGION_VAL}"

SOURCE_PROFILE="footbag-${TARGET_ENV}-source-profile"
RUNTIME_PROFILE="footbag-${TARGET_ENV}-runtime"
RUNTIME_ROLE="arn:aws:iam::${ACCOUNT_ID}:role/footbag-${TARGET_ENV}-app-runtime"

# Which key the host's files hold, for the line every ending prints.
KEY_IN_FORCE=NONE
key_in_force_line() { printf '%s %s\n' '---FOOTBAG-KEY-IN-FORCE---' "$KEY_IN_FORCE"; }

AWSCREDS_GROUP=awscreds
AWSCREDS_GID=1500

if ! getent group "$AWSCREDS_GROUP" >/dev/null 2>&1; then
  echo "    Creating group $AWSCREDS_GROUP (gid $AWSCREDS_GID)"
  groupadd --gid "$AWSCREDS_GID" "$AWSCREDS_GROUP"
fi
# A pre-existing group of this name with a different id would leave the
# containers' supplementary group pointing at the wrong thing, and the failure
# would look like unreadable credentials rather than a numbering mismatch.
_actual_gid="$(getent group "$AWSCREDS_GROUP" | cut -d: -f3)"
if [[ "$_actual_gid" != "$AWSCREDS_GID" ]]; then
  crr_error "group $AWSCREDS_GROUP has gid $_actual_gid, expected $AWSCREDS_GID. The compose files add the containers to gid $AWSCREDS_GID; reconcile before continuing."
  key_in_force_line
  crr_finish
fi

# Where the host keeps the chain. One assignment, never read from the stream,
# so nothing the caller sends can point the write anywhere else.
AWS_DIR="/root/.aws"

install -d -m 0750 -o root -g "$AWSCREDS_GROUP" "$AWS_DIR"
umask 077

# Each file is staged whole and installed in one step rather than edited in
# place: a partially-updated credential file authenticates as nothing and is
# harder to diagnose than a wrong one.
#
# The files this replaces are kept first, in root-only temp files (mode 0600
# under the umask above), so a new key that never proves can be taken back off
# the host and the one that worked put back. The trap shreds them with the
# staged copies, however the run ends.
_cred_tmp=$(mktemp)
_conf_tmp=$(mktemp)
_old_cred=$(mktemp)
_old_conf=$(mktemp)
trap 'shred -u "$_cred_tmp" "$_conf_tmp" "$_old_cred" "$_old_conf" 2>/dev/null || rm -f "$_cred_tmp" "$_conf_tmp" "$_old_cred" "$_old_conf"; key_in_force_line' EXIT
# A signal ends the run through the EXIT trap, never through bash's own
# fatal-signal handling, where a second signal can cut the cleanup short.
trap "trap '' HUP INT TERM; exit 129" HUP
trap "trap '' HUP INT TERM; exit 130" INT
trap "trap '' HUP INT TERM; exit 143" TERM

had_cred=0
had_conf=0
if [[ -f "${AWS_DIR}/credentials" ]]; then
  cat "${AWS_DIR}/credentials" > "$_old_cred"
  had_cred=1
fi
if [[ -f "${AWS_DIR}/config" ]]; then
  cat "${AWS_DIR}/config" > "$_old_conf"
  had_conf=1
fi
# The key id the host held, for the report if the new key has to be taken back,
# read from the source profile's own section: a file carrying another profile
# ahead of it would otherwise name a key that is not the one restored. An id is
# not a secret; the secret beside it is never printed.
old_key="$(awk -v want="[${SOURCE_PROFILE}]" '
  { line = $0; gsub(/^[ \t]+|[ \t\r]+$/, "", line) }
  line ~ /^\[/ { in_section = (line == want); next }
  in_section {
    eq = index(line, "=")
    if (eq == 0) next
    k = substr(line, 1, eq - 1); v = substr(line, eq + 1)
    gsub(/[ \t]+$/, "", k); gsub(/^[ \t]+/, "", v)
    if (k == "aws_access_key_id") { print v; exit }
  }' "$_old_cred")"

cat > "$_cred_tmp" <<EOF
[${SOURCE_PROFILE}]
aws_access_key_id = ${AKID}
aws_secret_access_key = ${SAK}
EOF

# The config is shared: the deploy keeps the logs profile in it and the origin
# certificate setup its challenge profile, and the containers cannot start
# without the first. So every section this script does not own is carried
# through line for line, and only the two written below are dropped, matched
# the way the AWS tools read a header (spaces and a trailing comment ignored).
: > "$_conf_tmp"
if (( had_conf )); then
  awk -v src="[profile${SOURCE_PROFILE}]" -v run="[profile${RUNTIME_PROFILE}]" '
    { h = $0; sub(/\][ \t]*[#;].*$/, "]", h); gsub(/[ \t\r]/, "", h) }
    h ~ /^\[.*\]$/ { skip = (h == src || h == run) }
    !skip' "$_old_conf" > "$_conf_tmp"
  # One blank line before the fresh sections, so a re-run does not grow the file.
  if [[ -s "$_conf_tmp" && -n "$(tail -n 1 "$_conf_tmp")" ]]; then
    echo >> "$_conf_tmp"
  fi
fi
cat >> "$_conf_tmp" <<EOF
[profile ${SOURCE_PROFILE}]
region = ${AWS_REGION_VAL}

[profile ${RUNTIME_PROFILE}]
role_arn = ${RUNTIME_ROLE}
source_profile = ${SOURCE_PROFILE}
region = ${AWS_REGION_VAL}
EOF

KEY_IN_FORCE=NEW
install -m 0640 -o root -g "$AWSCREDS_GROUP" "$_cred_tmp" "${AWS_DIR}/credentials"
install -m 0640 -o root -g "$AWSCREDS_GROUP" "$_conf_tmp" "${AWS_DIR}/config"

echo "    Installed ${AWS_DIR}/credentials and ${AWS_DIR}/config"

# Puts back what the host held before this run, and says which key that leaves
# in force, in RESTORE_SAID. A host that held no credentials file keeps the new
# files, since removing them would bring back nothing that worked, and the
# report says no key on it is proved.
RESTORE_SAID=""
restore_previous() {
  if (( ! had_cred )); then
    RESTORE_SAID="The host held no credentials file before this run, so nothing was restored: it keeps the new key ${AKID}, which is not proved, and no key on this host is proved to work."
    return 0
  fi
  local ok=1
  install -m 0640 -o root -g "$AWSCREDS_GROUP" "$_old_cred" "${AWS_DIR}/credentials" || ok=0
  if (( had_conf )); then
    install -m 0640 -o root -g "$AWSCREDS_GROUP" "$_old_conf" "${AWS_DIR}/config" || ok=0
  else
    rm -f -- "${AWS_DIR}/config" || ok=0
  fi
  if (( ok )); then
    KEY_IN_FORCE=PREVIOUS
    RESTORE_SAID="The files the host held before are restored, so the key in force on the host is ${old_key:-the one its previous file held (its ${SOURCE_PROFILE} section named no key id)}, as before this run."
  else
    RESTORE_SAID="The previous files could NOT all be put back, so the host may hold the new key ${AKID}, which is not proved."
  fi
}

# Prove the chain rather than assume it. A key that authenticates but cannot
# assume the role fails later, inside the application, as an opaque denial.
#
# A key IAM has only just issued can take some seconds to be accepted
# everywhere, so the proof is tried for up to a minute (12 tries, 5 seconds
# apart) before it counts as failed. A proof that never passes puts the
# previous files back and ends the run with the client's own reason marked.
CHAIN_PROOF_TRIES=12
CHAIN_PROOF_PAUSE_SECS=5
PROOF_WHY=""
prove_chain() {
  local src run
  if ! src="$(aws sts get-caller-identity --profile "$SOURCE_PROFILE" --query Arn --output text 2>&1)"; then
    PROOF_WHY="the source profile ${SOURCE_PROFILE} does not resolve: $(tail -n 1 <<<"$src")"
    return 1
  fi
  if ! run="$(aws sts get-caller-identity --profile "$RUNTIME_PROFILE" --query Arn --output text 2>&1)"; then
    PROOF_WHY="the runtime profile ${RUNTIME_PROFILE} does not resolve: $(tail -n 1 <<<"$run")"
    return 1
  fi
  echo "    source profile resolves as: ${src}"
  echo "    runtime profile resolves as: ${run}"
}
attempt=1
until prove_chain; do
  if (( attempt >= CHAIN_PROOF_TRIES )); then
    restore_previous
    crr_error "${PROOF_WHY} (still failing after ${CHAIN_PROOF_TRIES} tries over about a minute). ${RESTORE_SAID}"
    crr_finish
  fi
  attempt=$((attempt + 1))
  sleep "$CHAIN_PROOF_PAUSE_SECS"
done

# The deploy reads this marker to confirm the environment is pre-live before it
# will replace a database, and refuses on an unreadable one exactly as on a live
# one. Reading it here turns "the deploy mysteriously refused" into a check that
# passes or fails at the moment the credentials are installed.
#
# Only production has the marker, so on any other environment a parameter that
# does not exist is the expected answer. Anything else that stops the read (a
# denial, an unreachable endpoint, or production without its marker) is the
# failure the deploy would meet, so it is an error carrying the client's reason.
if marker="$(AWS_PROFILE="$RUNTIME_PROFILE" aws ssm get-parameter \
    --name "/footbag/${TARGET_ENV}/app/production_live" \
    --region "$AWS_REGION_VAL" \
    --query Parameter.Value --output text 2>&1)"; then
  echo "    go-live marker reads: ${marker}"
elif [[ "$TARGET_ENV" != production && "$marker" == *"(ParameterNotFound)"* ]]; then
  echo "    go-live marker: none on ${TARGET_ENV}, which carries no marker; only production does"
else
  crr_error "the go-live marker /footbag/${TARGET_ENV}/app/production_live could not be read through the runtime profile, and the deploy refuses on an unreadable marker: $(tail -n 1 <<<"$marker")"
fi
crr_finish
