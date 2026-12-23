#!/usr/bin/env bash
# restore-host.sh
#
# Restores an environment's host, in its own region, from the host's automatic
# snapshot, puts the real database back onto it, and proves the restored host
# answers as that environment. It is what the four-hour recovery objective for
# losing a host rests on.
#
# WHY THIS EXISTS.
#
# Everything on the host that is not the database is hand-bootstrapped and
# declared nowhere, so the automatic snapshot is the only copy of it. Restoring
# one by hand is a dozen console steps under pressure, and the dangerous ones
# are the quiet ones: the new instance boots with the provider's default
# firewall, which admits every address to SSH and to the site's origin port; it
# boots on the snapshot's day-old database and would serve, mail and take
# payments from it the moment CloudFront reaches it; the static IP left on the
# old instance keeps CloudFront pointed at a dead host; and the instance's name
# is part of its identity in Terraform, so the next plan proposes to destroy the
# restored host and build an empty one in its place. This run takes every step,
# in an order that keeps the old host available to go back to and the restored
# one off the public path until its database is the real one, and checks each
# outcome rather than each command.
#
# WHAT IT DOES, in order. Each step is decided from what AWS and Terraform
# report, so a run stopped anywhere is finished by running it again, from any
# operator workstation:
#
#   1. Preconditions: the caller is the footbag-operator IAM user; the
#      environment's instance and static IP exist and agree with Terraform; an
#      automatic snapshot exists, and which one will be used and its age is
#      shown. On production the email switch must read dark and have last
#      changed before that snapshot was taken, since the restored host sends
#      with the switch its snapshot carries until the run holds it. Then the
#      whole operation is stated and APPLY is asked for.
#   2. A manual snapshot of the current instance, waited on until available.
#      It is the record of this restore: its tags name the new instance, the
#      automatic snapshot used and when the restore started, which is how a
#      later run, --status and --delete-old find it.
#   3. The current instance stopped, never deleted, so it cannot keep writing
#      database backups or sending mail beside the restored one. A stop stuck in
#      "stopping" is forced only after its own typed APPLY. The newest database
#      backup it wrote is recorded on the manual snapshot, with its age against
#      the stop judged by the backup-staleness alarm's threshold as Terraform
#      records it, because the database restore in step 7 needs it named: the
#      restored host's own day-old database must never be taken for the newest.
#   4. A new instance from the automatic snapshot, under a new name, because a
#      Lightsail instance's name cannot be reused while the old one exists and
#      cannot be changed. Same zone, bundle, key pair, address type and
#      snapshot time as the old one, and the tags the tree gives what it manages.
#      With --instance-snapshot, the new instance is built from that named
#      instance snapshot instead: the one a step or a replacement took of this
#      environment's host before it changed anything, which is the way back
#      when the automatic snapshots carry the change itself. The snapshot must
#      be available and taken of an instance this environment's host is named
#      for; the record's source tag names it, so a resumed run builds from the
#      same one.
#   5. The old instance's firewall, less the origin port (80), written onto the
#      new one as soon as Lightsail accepts the write, and read back, because a
#      snapshot carries no firewall rules and CloudFront must not reach the host
#      yet. Then the instance is waited on until running.
#   6. The static IP moved to the new instance and read back, so the CloudFront
#      origin and every allowlist keep working unchanged.
#   7. The real database put back: the host, reached over a pin built from the
#      new instance's keys in the Lightsail API, confirms it is this environment,
#      has its service and backup timer stopped, gets the recorded last backup
#      through scripts/restore-db.sh (which asks for its own APPLY), and then has
#      its backup timer started again.
#   8. The new instance adopted into Terraform so a plan shows no replacement:
#      the instance's name written into the environment's values file; a plan
#      read and found to change nothing but the instance, its firewall and the
#      static IP's attachment, and the new instance read and found to match the
#      old one and the tree; only then the old instance and its firewall removed
#      from state (they are not destroyed), and the tree's import block taking
#      the new instance in through scripts/terraform-apply.sh, after a plan of
#      its own has been read and found to destroy nothing and change nothing
#      else. That apply restores the declared firewall, opening the origin port,
#      which is then read back.
#   9. The host-key pin re-taken through scripts/install-known-hosts.sh and
#      proved against the new instance's keys from the Lightsail API.
#  10. The restored host asked which environment it is (require_host_is), and
#      the site asked for readiness through the public base address it records.
#      Then its sshd posture, which the snapshot carried back with everything
#      else, proved hardened through scripts/harden-sshd.sh --expect-hardened,
#      applying the hardened settings first (--apply, which on production asks
#      for its own APPLY) when it is not.
#  11. The snapshot's database proved never to have reached the bucket: every
#      backup under routine/, hourly/ and daily/ written since the new
#      instance was created records an audit row no older than the restored
#      one's (read from its hourly/ or daily/ copy once it has aged out of
#      routine/), at least one was
#      written (waiting on the backup timer's next run), and the host's journal
#      since boot shows the backup refusing the snapshot's database. Then every
#      bootstrap step read through scripts/bootstrap-host.sh --status, after
#      that wait so the backup it reads has run; a pending row fails the
#      restore and names the command that finishes it.
#  12. The elapsed time printed against the four-hour objective, taken before
#      step 11's wait.
#
# A restore whose new instance is itself lost before --delete-old is not stuck:
# when the open restore is complete and its host no longer proves itself, the
# record is marked superseded and a fresh restore starts with that instance as
# the old one. The instance the earlier restore replaced stays stopped.
#
# --delete-old is a separate run with its own APPLY naming the old instance. It
# deletes it only after the restored host passes the same identity and
# readiness checks again, and only when the static IP and Terraform both name
# the new one. Writes the old host made after the restore snapshot are on the
# stopped instance alone unless its shutdown backup reached the bucket, so the
# delete first looks for a backup stamped after the stop was asked for (a tag
# the restore writes on the old instance); with none, it takes a manual
# snapshot of the stopped instance and refuses to delete if that fails.
#
# WHAT IT REFUSES.
#
#   - A target it was not given. There is no default.
#   - Any caller but the footbag-operator IAM user, as AWS reports it. The job
#     role is denied the Lightsail call that reads host keys, and a run that
#     cannot re-pin the host would leave every later script refusing it.
#   - A run with no terminal for the typed confirmation, and --yes. Nothing
#     supplies APPLY in advance.
#   - A static IP or Terraform state that disagrees with itself about which
#     instance is the environment's host, before anything is changed.
#   - An instance with no successful automatic snapshot.
#   - An --instance-snapshot that Lightsail does not hold, that is not
#     available, that was taken of an instance this environment's host is not
#     named for, or whose name is not one a step (-pre-step-) or a replacement
#     (-pre-replace-) gives the snapshot it takes first.
#   - Opening the origin port before the real database is in place: with no
#     last backup recorded, a host that does not confirm it is this
#     environment, a service that will not stop, or a database restore that does
#     not complete, the run stops with port 80 closed.
#   - Removing anything from Terraform state while a plan changes anything but
#     the instance, its firewall and the static IP's attachment, or while the new
#     instance's blueprint, bundle, key pair or zone differs from the old one's
#     or the tree's.
#   - A Terraform plan that destroys anything, replaces anything, or changes
#     anything beyond the adoption. That plan is shown and the run stops.
#   - Deleting the old instance in the same run that restored it, or before
#     the restored host has proved itself.
#
# An interrupt (Ctrl-C) before the static IP has moved deletes the new
# instance, if this run created it: until then nothing outside this run points
# at it, and it is a host running a day-old database. Once the static IP is on
# it, an interrupt leaves everything where it stands and says so; run again to
# finish. Nothing this run did not create is ever deleted, and the old
# instance is only ever stopped. Every temporary file (saved plans, plan
# output, the values-file copy, the pin built from the API) lives in one private
# directory that is shredded and removed however the run ends.
#
# Usage. The checks and the database restore run on the restored host, which
# comes back with the sudo password in force when the snapshot was taken, so
# that is the password to give: staging's on stdin, line 1, from a file holding
# it; production's asked for once at the terminal and handed on to every
# sibling script the run starts. If the password was rotated after the
# snapshot, the restore's closing text names the rotation to run again:
#
#   < ~/AWS/AWS_OPERATOR.txt bash scripts/restore-host.sh --target staging
#   bash scripts/restore-host.sh --target production
#   < ~/AWS/AWS_OPERATOR.txt bash scripts/restore-host.sh --target staging \
#       --instance-snapshot footbag-staging-web-pre-step-20261026T072800Z
#   < ~/AWS/AWS_OPERATOR.txt bash scripts/restore-host.sh --target staging --delete-old
#   bash scripts/restore-host.sh --target staging --status
#   bash scripts/restore-host.sh --target staging --dry-run
#
# Flags:
#   --target <staging|production>  required; never defaulted.
#   --restore-date YYYY-MM-DD      restore an older automatic snapshot than the
#                                  newest. Only when starting a restore.
#   --instance-snapshot <name>     restore from this Lightsail instance snapshot
#                                  (a -pre-step- or -pre-replace- one) instead of
#                                  an automatic snapshot. Only when starting a
#                                  restore, and not with --restore-date.
#   --db-snapshot <key>            the database backup to restore when the run
#                                  recorded none (no backup of the old host was
#                                  found). Refused when one is recorded.
#   --delete-old                   delete the instance a finished restore
#                                  replaced, after proving the restored host.
#   --status                       report each step of the open restore, read
#                                  only; needs no credential.
#   --dry-run                      state what a run would do; reaches nothing.
#   --live-recovery                a real recovery of a live production. Without
#                                  it a restore refuses while the production-live
#                                  marker reads anything but false, or cannot be
#                                  read; the readiness sitting never passes it.
#
# Test seams (CI only; operators never set these), each announced on stderr:
# RESTORE_HOST_AWS_BIN, RESTORE_HOST_TERRAFORM_BIN and RESTORE_HOST_CURL_BIN
# replace the three tools; RESTORE_HOST_TF_APPLY, RESTORE_HOST_PIN_INSTALLER and
# RESTORE_HOST_RESTORE_DB replace scripts/terraform-apply.sh,
# scripts/install-known-hosts.sh and scripts/restore-db.sh;
# RESTORE_HOST_HARDEN_SSHD and RESTORE_HOST_BOOTSTRAP_HOST replace
# scripts/harden-sshd.sh and scripts/bootstrap-host.sh;
# RESTORE_HOST_VALUES_FILE names the values file written in step 8;
# RESTORE_HOST_NOW fixes the clock (epoch seconds); RESTORE_HOST_POLL_TRIES and
# RESTORE_HOST_POLL_SECS bound every wait. The identity check uses
# AWS_IDENTITY_BIN and the host checks FOOTBAG_HOST_SSH_BIN, both announced by
# their libraries.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# confirm_from_tty, require_target, require_operator_stdin, require_host_is.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"
# shellcheck source=lib/backup-key.sh
source "${SCRIPT_DIR}/lib/backup-key.sh"
# host_access_mint: the one place a host's keys are read from Lightsail.
# shellcheck source=lib/host-access-mint.sh
source "${SCRIPT_DIR}/lib/host-access-mint.sh"

REGION="us-east-1"
# The recovery objective for losing a host in its own region.
OBJECTIVE_SECS=$(( 4 * 3600 ))
# A day between automatic snapshots plus the grace a daily job is allowed; an
# older newest snapshot is used if the operator confirms, but said plainly.
STALE_SNAPSHOT_SECS=$(( 26 * 3600 ))
TAG_STATE="footbag-restore-state"
TAG_TO="footbag-restore-to"
TAG_SOURCE="footbag-restore-source"
TAG_STARTED="footbag-restore-started"
# On the old instance itself: when its stop was asked for, as a backup key's
# UTC stamp, so --delete-old can tell whether the backup the host takes as it
# stops reached the bucket.
TAG_STOP_REQUESTED="footbag-restore-stop-requested"
TAG_BACKUP="footbag-restore-last-backup"
TAG_DB="footbag-restore-db"
# The Terraform addresses the adoption touches: the instance, what is built on
# it, and the parameter publishing its name, which the rename updates.
TF_INSTANCE="aws_lightsail_instance.web"
TF_PORTS="aws_lightsail_instance_public_ports.web"
TF_ATTACH="aws_lightsail_static_ip_attachment.web"
TF_NAME_PARAM="aws_ssm_parameter.app_lightsail_instance_name"
# The port CloudFront reaches the origin on. Kept closed on the restored host
# until its database is the real one.
ORIGIN_PORT=80

TARGET=""
MODE="restore"
LIVE_RECOVERY=0
RESTORE_DATE=""
INSTANCE_SNAPSHOT=""
DB_SNAPSHOT=""

die() { cr_die "restore-host: $*"; }
# A refusal of the invocation itself, decided from the flags alone before AWS
# or the host is reached: the usage status 2, where die's 1 is a refusal made
# after looking.
refuse_usage() { cr_error "restore-host: $*"; exit 2; }

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${REPO_ROOT}/scripts/${BASH_SOURCE[0]##*/}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)       TARGET="${2:-}"; shift 2 || { cr_error "restore-host: --target requires an argument"; exit 2; } ;;
    --restore-date) RESTORE_DATE="${2:-}"; shift 2 || { cr_error "restore-host: --restore-date requires an argument"; exit 2; } ;;
    --instance-snapshot) INSTANCE_SNAPSHOT="${2:-}"; shift 2 || { cr_error "restore-host: --instance-snapshot requires a snapshot name"; exit 2; } ;;
    --db-snapshot)  DB_SNAPSHOT="${2:-}"; shift 2 || { cr_error "restore-host: --db-snapshot requires an argument"; exit 2; } ;;
    --delete-old)   MODE="delete-old"; shift ;;
    --status)       MODE="status"; shift ;;
    --dry-run)      MODE="dry-run"; shift ;;
    --live-recovery) LIVE_RECOVERY=1; shift ;;
    --yes)
      cr_error "restore-host: --yes is refused. Replacing a host is confirmed at a terminal, every time."
      exit 2 ;;
    -h|--help) usage 0 ;;
    *) cr_error "restore-host: unknown argument '$1' (try --help)"; exit 2 ;;
  esac
done

require_target "$TARGET" staging production || exit 2
if [[ -n "$RESTORE_DATE" ]]; then
  [[ "$MODE" == "restore" ]] || refuse_usage "--restore-date applies only when starting a restore"
  [[ "$RESTORE_DATE" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || refuse_usage "--restore-date must be YYYY-MM-DD (got '${RESTORE_DATE}')"
fi
if [[ -n "$INSTANCE_SNAPSHOT" ]]; then
  [[ "$MODE" == "restore" ]] || refuse_usage "--instance-snapshot applies only when starting a restore"
  [[ -z "$RESTORE_DATE" ]] || refuse_usage "--instance-snapshot and --restore-date name two different sources; give one"
fi
# The one shape a database backup key has (BACKUP_KEY_RE, from the backup key
# library the database restore shares). Every key this run hands to the
# database restore is held to it, whether typed, read from a tag or listed.
if [[ -n "$DB_SNAPSHOT" ]]; then
  [[ "$MODE" == "restore" ]] || refuse_usage "--db-snapshot applies only to a restore run"
  [[ "$DB_SNAPSHOT" =~ $BACKUP_KEY_RE ]] \
    || refuse_usage "--db-snapshot must be a backup key such as routine/YYYY/MM/DD/footbag-YYYYMMDDTHHMMSSZ.db.gz (got '${DB_SNAPSHOT}')"
fi

ALIAS="footbag-${TARGET}"
CANON="footbag-${TARGET}-web"
STATIC_IP_NAME="${CANON}-ip"
TF_DIR="terraform/${TARGET}"
# The instance names this environment's host can carry: the original, and a
# restore's, which is the original plus the minute it was made.
NAME_PATTERN="^${CANON}(-r[0-9]{12})?$"

# A restore's source, as its record's tag holds it: the date of an automatic
# snapshot, or the name of an instance snapshot.
is_date_source() { [[ "$1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; }
source_label() {
  if is_date_source "$1"; then
    printf 'the automatic snapshot of %s' "$1"
  else
    printf 'the instance snapshot %s' "$1"
  fi
}

if [[ "$MODE" == "dry-run" ]]; then
  cat <<EOF
restore-host --target ${TARGET}: dry run, nothing reached.

A restore run would, deciding each step from what AWS and Terraform report:
  1. prove the caller is footbag-operator; read the instance Terraform names,
     the static IP ${STATIC_IP_NAME} and the instance's automatic snapshots;
     show the snapshot it will use and its age; ask for APPLY
  2. take a manual snapshot of the current instance (the restore's record)
  3. stop the current instance (forcing a stuck stop only after its own APPLY)
     and record its newest database backup and that backup's age
  4. create ${CANON}-r<YYYYMMDDHHMM> from the automatic snapshot, or from the
     instance snapshot --instance-snapshot names
  5. copy the old instance's firewall onto it, without port ${ORIGIN_PORT}
  6. move ${STATIC_IP_NAME} onto it
  7. stop its service and backup timer, restore the recorded backup onto it with
     scripts/restore-db.sh (its own APPLY), and start the backup timer again
  8. write lightsail_instance_name into ${TF_DIR}/terraform.tfvars, check the
     plan changes only the adoption and the new instance matches, remove the
     old instance and its firewall from Terraform state, and apply the import
     through scripts/terraform-apply.sh, which opens port ${ORIGIN_PORT}
  9. re-take the host-key pin with scripts/install-known-hosts.sh
 10. check the host records FOOTBAG_ENV=${TARGET} and the site reports ready, then prove
     its sshd hardened with scripts/harden-sshd.sh, applying the settings first if not
 11. prove no backup written since ${CANON}-r<YYYYMMDDHHMM> was created holds the snapshot's
     database, that backups resumed, and that the host's backup refused it; then read
     every bootstrap step with scripts/bootstrap-host.sh --status
 12. print the elapsed time against the four-hour objective

--delete-old would then delete the stopped old instance, after its own APPLY.
EOF
  exit 0
fi

AWS_BIN="${RESTORE_HOST_AWS_BIN:-aws}"
TF_BIN="${RESTORE_HOST_TERRAFORM_BIN:-terraform}"
CURL_BIN="${RESTORE_HOST_CURL_BIN:-curl}"
TF_APPLY="${RESTORE_HOST_TF_APPLY:-${SCRIPT_DIR}/terraform-apply.sh}"
PIN_INSTALLER="${RESTORE_HOST_PIN_INSTALLER:-${SCRIPT_DIR}/install-known-hosts.sh}"
RESTORE_DB="${RESTORE_HOST_RESTORE_DB:-${SCRIPT_DIR}/restore-db.sh}"
HARDEN_SSHD="${RESTORE_HOST_HARDEN_SSHD:-${SCRIPT_DIR}/harden-sshd.sh}"
BOOTSTRAP_HOST="${RESTORE_HOST_BOOTSTRAP_HOST:-${SCRIPT_DIR}/bootstrap-host.sh}"
VALUES_FILE="${RESTORE_HOST_VALUES_FILE:-${TF_DIR}/terraform.tfvars}"
POLL_TRIES="${RESTORE_HOST_POLL_TRIES:-120}"
POLL_SECS="${RESTORE_HOST_POLL_SECS:-10}"
for seam in RESTORE_HOST_AWS_BIN RESTORE_HOST_TERRAFORM_BIN RESTORE_HOST_CURL_BIN \
            RESTORE_HOST_TF_APPLY RESTORE_HOST_PIN_INSTALLER RESTORE_HOST_RESTORE_DB \
            RESTORE_HOST_HARDEN_SSHD RESTORE_HOST_BOOTSTRAP_HOST \
            RESTORE_HOST_VALUES_FILE RESTORE_HOST_NOW RESTORE_HOST_POLL_TRIES RESTORE_HOST_POLL_SECS; do
  [[ -n "${!seam:-}" ]] && echo "restore-host: TEST SEAM ${seam} is set; this run proves nothing about the estate." >&2
done

command -v jq >/dev/null 2>&1 || die "jq is required: the Terraform plan and the firewall are judged from JSON"

now_epoch() { printf '%s' "${RESTORE_HOST_NOW:-$(date -u +%s)}"; }

# One private directory for every temporary file this run makes: saved plans
# (zips carrying resolved values from state, secrets among them), plan output,
# the values-file copy and the pin built from the Lightsail API. It is made here,
# in the run itself, because a file made inside a command substitution is made
# in a subshell whose bookkeeping the exit trap never sees. Whatever lands in it,
# from whichever subshell, goes when the run ends, however it ends.
umask 077
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/footbag-restore-host.XXXXXX")" || die "could not create a private temporary directory"
# A shred or removal that fails is returned, so the closing report lists it as
# a warning with the tool's words: a saved plan left readable is worth knowing.
cleanup_tmp() {
  local rc=0
  [[ -n "${TMP_DIR:-}" && -d "$TMP_DIR" ]] || return 0
  find "$TMP_DIR" -type f -exec shred -u {} + || rc=$?
  rm -rf -- "$TMP_DIR" || rc=$?
  return "$rc"
}
cr_cleanup cleanup_tmp
tmp_file() { mktemp "${TMP_DIR}/$1.XXXXXX"; }

# Set once this run has itself created the new instance, and once the static
# IP is confirmed on it. Together they decide what an interrupt may undo.
CREATED_NEW=0
IP_MOVED=0
NEW=""

aws_ls() { "$AWS_BIN" lightsail "$@" --region "$REGION" </dev/null; }
tf() { "$TF_BIN" -chdir="$TF_DIR" "$@" </dev/null; }

# Registered with the closing-report library, which owns the traps, and acting
# only when the run is ending on an interrupt (130, 143 or 129): an ordinary
# failure leaves the new instance for a re-run to pick up. Registered after the
# temporary directory's cleanup, so it runs first and still has the directory to
# keep the tool's words in.
undo_on_interrupt() {
  case "$(cr_exit_status)" in 130|143|129) ;; *) return 0 ;; esac
  echo "" >&2
  echo "restore-host: interrupted." >&2
  if (( CREATED_NEW )) && (( ! IP_MOVED )) && [[ -n "$NEW" ]]; then
    # Read live rather than trusted from the flag: an attach in flight when the
    # interrupt landed may have completed, and then the instance is in use.
    local row="" to="" err=""
    err="$(tmp_file undo-err)" || err="/dev/null"
    row="$(aws_ls get-static-ip --static-ip-name "$STATIC_IP_NAME" \
          --query 'staticIp.[isAttached,attachedTo,ipAddress]' --output text 2>"$err")" || row=""
    IFS=$'\t' read -r _ to _ <<< "$row"
    if [[ -z "$row" ]]; then
      cr_warn "the static IP could not be read after the interrupt, so ${NEW} is left in place; check it before running again: $(tail -n 1 "$err")"
    elif [[ "$to" == "$NEW" ]]; then
      echo "  The static IP is on ${NEW}, so it is in use and is left in place. Run again to finish." >&2
    else
      echo "  Deleting ${NEW}, which this run created and nothing points at yet." >&2
      if aws_ls delete-instance --instance-name "$NEW" --force-delete-add-ons >/dev/null 2>"$err"; then
        echo "  Deleted. The old instance is as this run left it; run again to start over." >&2
      else
        cr_error "the delete of ${NEW}, which this run created and nothing points at, was refused; remove it in Lightsail once you have checked it: $(tail -n 1 "$err")"
      fi
    fi
  else
    echo "  Nothing this run created is unreferenced, so everything is left as it stands." >&2
    echo "  Run again to finish, or --status to see where it stopped." >&2
  fi
  return 0
}
cr_cleanup undo_on_interrupt

# ── Facts, read from AWS ─────────────────────────────────────────────────────

# instance_row <name>: sets I_STATE I_AZ I_BUNDLE I_KEY I_IPTYPE I_SNAPTIME.
# Returns 1 when no such instance exists. Read from the listing rather than a
# single-instance call, so absence is an answer and not an error to interpret.
instance_row() {
  local want="$1" rows n s az b k ip t
  rows="$(aws_ls get-instances --query \
    'instances[].[name,state.name,location.availabilityZone,bundleId,sshKeyName,ipAddressType,addOns[?name==`AutoSnapshot`].snapshotTimeOfDay|[0]]' \
    --output text)" || die "could not list the Lightsail instances"
  I_STATE="" I_AZ="" I_BUNDLE="" I_KEY="" I_IPTYPE="" I_SNAPTIME=""
  while IFS=$'\t' read -r n s az b k ip t; do
    [[ "$n" == "$want" ]] || continue
    I_STATE="$s" I_AZ="$az" I_BUNDLE="$b" I_KEY="$k" I_IPTYPE="$ip" I_SNAPTIME="$t"
    return 0
  done <<< "$rows"
  return 1
}

# instance_identity <name>: prints "blueprint<TAB>bundle<TAB>key pair<TAB>zone"
# as Lightsail reports the instance itself.
instance_identity() {
  aws_ls get-instance --instance-name "$1" \
    --query 'instance.[blueprintId,bundleId,sshKeyName,location.availabilityZone]' --output text \
    || die "could not read the instance $1"
}

# static_ip_row: sets SIP_ATTACHED (True/False), SIP_TO and SIP_ADDR.
static_ip_row() {
  local row
  row="$(aws_ls get-static-ip --static-ip-name "$STATIC_IP_NAME" \
    --query 'staticIp.[isAttached,attachedTo,ipAddress]' --output text)" \
    || die "could not read the static IP ${STATIC_IP_NAME}"
  IFS=$'\t' read -r SIP_ATTACHED SIP_TO SIP_ADDR <<< "$row"
  [[ "$SIP_TO" == "None" ]] && SIP_TO=""
  return 0
}

# find_record: the open restore for this environment, if any. Sets REC_NAME,
# REC_FROM (the old instance), REC_SNAP_STATE, REC_TO (the new instance),
# REC_SOURCE (the automatic snapshot date), REC_STARTED, REC_BACKUP (the last
# backup the old instance wrote) and REC_DB (the backup restored onto the new
# instance, once it has been).
find_record() {
  local rows name from state rstate to source started backup db found=0
  rows="$(aws_ls get-instance-snapshots --query \
    "instanceSnapshots[].[name,fromInstanceName,state,tags[?key=='${TAG_STATE}'].value|[0],tags[?key=='${TAG_TO}'].value|[0],tags[?key=='${TAG_SOURCE}'].value|[0],tags[?key=='${TAG_STARTED}'].value|[0],tags[?key=='${TAG_BACKUP}'].value|[0],tags[?key=='${TAG_DB}'].value|[0]]" \
    --output text)" || die "could not list the instance snapshots"
  REC_NAME="" REC_FROM="" REC_SNAP_STATE="" REC_TO="" REC_SOURCE="" REC_STARTED="" REC_BACKUP="" REC_DB=""
  while IFS=$'\t' read -r name from state rstate to source started backup db; do
    [[ "$rstate" == "open" && "$from" =~ $NAME_PATTERN ]] || continue
    found=$(( found + 1 ))
    REC_NAME="$name" REC_FROM="$from" REC_SNAP_STATE="$state" REC_TO="$to"
    REC_SOURCE="$source" REC_STARTED="$started" REC_BACKUP="$backup" REC_DB="$db"
  done <<< "$rows"
  [[ "$REC_BACKUP" == "None" ]] && REC_BACKUP=""
  [[ "$REC_DB" == "None" ]] && REC_DB=""
  # A tag anyone with tagging rights could have written is checked before it
  # becomes the key a restore puts in place.
  [[ -z "$REC_BACKUP" || "$REC_BACKUP" =~ $BACKUP_KEY_RE ]] \
    || die "the restore record ${REC_NAME} names a backup that is not a backup key ('${REC_BACKUP}'); fix or remove its ${TAG_BACKUP} tag"
  [[ -z "$REC_DB" || "$REC_DB" =~ $BACKUP_KEY_RE ]] \
    || die "the restore record ${REC_NAME} names a restored database that is not a backup key ('${REC_DB}'); fix or remove its ${TAG_DB} tag"
  (( found <= 1 )) || die "${found} open restores are recorded for ${TARGET}; resolve them in Lightsail before running this"
  (( found == 1 ))
}

tf_output() {
  local name="$1" v
  v="$(tf output -raw "$name" 2>/dev/null)" || die "could not read ${TF_DIR} output ${name}"
  printf '%s' "$v"
}

# poll_until <command...>: true once the command succeeds within the bound.
poll_until() {
  local i
  for (( i = 1; i <= POLL_TRIES; i++ )); do
    "$@" && return 0
    (( i < POLL_TRIES )) && sleep "$POLL_SECS"
  done
  return 1
}

poll() {
  local what="$1"
  shift
  poll_until "$@" || die "gave up waiting for ${what}"
}

instance_is() { instance_row "$1" && [[ "$I_STATE" == "$2" ]]; }
snapshot_available() { find_record && [[ "$REC_SNAP_STATE" == "available" ]]; }

elapsed_line() {
  local started="$1" now secs
  now="$(now_epoch)"
  secs=$(( now - started ))
  if (( secs <= OBJECTIVE_SECS )); then
    printf 'elapsed %dh %02dm, within the 4-hour in-region recovery objective' $(( secs / 3600 )) $(( secs % 3600 / 60 ))
  else
    printf 'elapsed %dh %02dm, OVER the 4-hour in-region recovery objective' $(( secs / 3600 )) $(( secs % 3600 / 60 ))
  fi
}

port_states() {
  aws_ls get-instance-port-states --instance-name "$1" --output json \
    | jq -c '[.portStates[]? | {fromPort, toPort, protocol,
               cidrs: ((.cidrs // []) | sort), ipv6Cidrs: ((.ipv6Cidrs // []) | sort),
               cidrListAliases: ((.cidrListAliases // []) | sort)}] | sort_by(.fromPort, .protocol)'
}

# A firewall less every rule that covers the origin port.
without_origin() {
  jq -c --argjson p "$ORIGIN_PORT" '[.[] | select((.fromPort <= $p and .toPort >= $p) | not)]'
}

# ── The last real backup, judged against the backup alarm ────────────────────

# Sets ALARM_MINUTES to the staleness threshold, in minutes, of the backup alarm
# Terraform manages, read from state; empty when the alarm is not deployed. A
# state that cannot be read is a warning with Terraform's words, never taken for
# an alarm that is not there. Sets a variable rather than printing, so the
# warning is recorded in this shell and not lost in a substitution's.
ALARM_MINUTES=""
backup_alarm_minutes() {
  local json err
  ALARM_MINUTES=""
  err="$(tmp_file tf-show-err)"
  if ! json="$(tf show -json 2>"$err")"; then
    cr_warn "could not read ${TF_DIR} state for the backup alarm's threshold, so the backup's age is not judged: $(tail -n 1 "$err")"
    return 0
  fi
  if ! ALARM_MINUTES="$(jq -r '[.values.root_module.resources[]?
              | select(.type == "aws_cloudwatch_metric_alarm" and .name == "db_backup_age")
              | .values.threshold][0] // empty' <<< "$json" 2>"$err")"; then
    ALARM_MINUTES=""
    cr_warn "could not read the backup alarm's threshold from ${TF_DIR} state, so the backup's age is not judged: $(tail -n 1 "$err")"
  fi
  return 0
}

report_backup_age() {
  local key="$1" stopped="$2" taken age minutes
  if ! taken="$(backup_key_epoch "$key")"; then
    cr_warn "the age of ${key} cannot be read from its name; anything ${OLD} wrote after it is only on the stopped ${OLD}, not in the manual snapshot ${REC_NAME}, which was taken before the stop."
    return 0
  fi
  age=$(( stopped - taken ))
  (( age < 0 )) && age=0
  printf '    last database backup %s, written %dh %02dm before the stop\n' "$key" $(( age / 3600 )) $(( age % 3600 / 60 ))
  backup_alarm_minutes
  minutes="${ALARM_MINUTES%%.*}"
  if [[ ! "$minutes" =~ ^[0-9]+$ ]]; then
    echo "    (no backup-staleness alarm is in ${TF_DIR} state to judge that age against;"
    echo "    anything ${OLD} wrote after it is only on the stopped ${OLD}, not in the manual"
    echo "    snapshot ${REC_NAME}, which was taken before the stop)"
  elif (( age > minutes * 60 )); then
    cr_warn "the last database backup is older than the ${minutes}-minute backup alarm threshold. Anything ${OLD} wrote after it is only on the stopped ${OLD}, not in the restored database nor in the manual snapshot ${REC_NAME}, which was taken before the stop."
  fi
  return 0
}

# ── The Terraform plan, read before anything is applied ─────────────────────

# plan_json: plans the tree into a private file and prints its JSON.
plan_json() {
  local plan out
  plan="$(tmp_file plan)"
  out="$(tmp_file plan-log)"
  if ! tf plan -input=false -no-color -out="$plan" >"$out" 2>&1; then
    sed 's/^/    /' "$out" >&2
    die "terraform plan failed on ${TF_DIR}"
  fi
  tf show -json "$plan" 2>/dev/null || die "could not read the plan back as JSON"
}

# Before the old instance leaves state: the plan may replace the instance, its
# firewall and the static IP's attachment, and must change nothing else.
# Anything else refused only after the removal would strand the restored host
# outside Terraform while it is resolved.
check_pre_plan() {
  local json="$1" problems
  problems="$(printf '%s' "$json" | jq -r --arg inst "$TF_INSTANCE" --arg ports "$TF_PORTS" --arg attach "$TF_ATTACH" \
      --arg param "$TF_NAME_PARAM" --arg new "$NEW" '
    def renamed: .address == $param and .change.actions == ["update"] and .change.after.value == $new;
    [ .resource_changes[]? | select(.address != $inst and .address != $ports and .address != $attach)
        | select(renamed | not) ] as $other
    | [ ( $other[] | select(.change.actions | index("delete")) | "\(.address) would be destroyed or replaced" ),
        ( $other[] | select((.change.actions | index("delete")) | not)
                   | select(.change.actions != ["no-op"] and .change.actions != ["read"])
                   | "\(.address) plans \(.change.actions | join("+")), which is not part of the adoption" )
      ] | unique | .[]')"
  if [[ -n "$problems" ]]; then
    echo "restore-host: the plan changes more than the adoption, so nothing is removed from state:" >&2
    printf '%s\n' "$problems" | sed 's/^/    - /' >&2
    return 1
  fi
  return 0
}

# Before the old instance leaves state: the new instance, as Lightsail reports
# it, has the old instance's blueprint, bundle, key pair and zone, and the tree
# plans the same ones. A difference would make the import a replacement.
check_new_matches() {
  local json="$1" tree old new problems="" i
  local labels=("blueprint" "bundle" "key pair" "availability zone")
  tree="$(printf '%s' "$json" | jq -r --arg inst "$TF_INSTANCE" '
    [ .resource_changes[]? | select(.address == $inst) ][0].change.after // {}
    | [ (.blueprint_id // "unknown"), (.bundle_id // "unknown"), (.key_pair_name // "unknown"), (.availability_zone // "unknown") ]
    | @tsv')"
  old="$(instance_identity "$OLD")"
  new="$(instance_identity "$NEW")"
  local -a t o n
  IFS=$'\t' read -r -a t <<< "$tree"
  IFS=$'\t' read -r -a o <<< "$old"
  IFS=$'\t' read -r -a n <<< "$new"
  for (( i = 0; i < 4; i++ )); do
    if [[ "${n[$i]:-}" != "${o[$i]:-}" || "${n[$i]:-}" != "${t[$i]:-}" ]]; then
      problems+="    - ${labels[$i]}: ${NEW} has '${n[$i]:-}', ${OLD} has '${o[$i]:-}', the tree plans '${t[$i]:-}'"$'\n'
    fi
  done
  if [[ -n "$problems" ]]; then
    echo "restore-host: ${NEW} does not match ${OLD} and the tree, so nothing is removed from state:" >&2
    printf '%s' "$problems" >&2
    return 1
  fi
  return 0
}

# The plan, once the old instance has left state, must import exactly the new
# instance, create its firewall on it, leave the static IP's attachment alone,
# destroy nothing, and change nothing else in the tree.
check_adoption_plan() {
  local json="$1" problems
  problems="$(printf '%s' "$json" | jq -r --arg inst "$TF_INSTANCE" --arg ports "$TF_PORTS" \
      --arg param "$TF_NAME_PARAM" --arg new "$NEW" '
    def renamed: .address == $param and .change.actions == ["update"] and .change.after.value == $new;
    [ .resource_changes[]? ] as $rc
    | ( [ $rc[] | select(.address == $inst) ][0] ) as $i
    | ( [ $rc[] | select(.address == $ports) ][0] ) as $p
    | [
        ( if $i == null then "the plan does not mention \($inst)"
          elif ($i.change.importing.id // "") != $new then "\($inst) is not imported as \($new)"
          elif ($i.change.actions | (. == ["no-op"] or . == ["update"]) | not) then "\($inst) plans \($i.change.actions | join("+")), not an import"
          else empty end ),
        ( if $p == null or $p.change.actions != ["create"] or ($p.change.after.instance_name // "") != $new
          then "\($ports) is not a create on \($new)" else empty end ),
        ( $rc[] | select(.change.actions | index("delete")) | "\(.address) would be destroyed or replaced" ),
        ( $rc[] | select(.address != $inst and .address != $ports)
                | select(renamed | not)
                | select(.change.actions != ["no-op"] and .change.actions != ["read"])
                | "\(.address) plans \(.change.actions | join("+")), which is not part of the adoption" )
      ] | unique | .[]')"
  if [[ -n "$problems" ]]; then
    echo "restore-host: the adoption plan is not the expected one, so nothing is applied:" >&2
    printf '%s\n' "$problems" | sed 's/^/    - /' >&2
    return 1
  fi
  return 0
}

# ── Preconditions ────────────────────────────────────────────────────────────

aws_profile_ensure || exit 1

if [[ "$MODE" == "status" ]]; then
  echo "== restore-host status: ${TARGET} =="
  tf_name="$(tf_output lightsail_instance_name)"
  static_ip_row
  echo "  Terraform names:   ${tf_name}"
  echo "  static IP on:      ${SIP_TO:-nothing}"
  if ! find_record; then
    echo "  no restore is open for ${TARGET}."
    exit 0
  fi
  echo "  open restore:      ${REC_FROM} -> ${REC_TO}, from $(source_label "$REC_SOURCE")"
  echo "  $(elapsed_line "$REC_STARTED")"
  step() { printf '  %-44s %s\n' "$1" "$2"; }
  step "manual snapshot ${REC_NAME}" "$REC_SNAP_STATE"
  if instance_row "$REC_FROM"; then step "old instance ${REC_FROM}" "$I_STATE"; else step "old instance ${REC_FROM}" "deleted"; fi
  step "last real database backup" "${REC_BACKUP:-not recorded}"
  if instance_row "$REC_TO"; then step "new instance ${REC_TO}" "$I_STATE"; else step "new instance ${REC_TO}" "pending"; fi
  if [[ "$SIP_TO" == "$REC_TO" ]]; then step "static IP moved" "done"; else step "static IP moved" "pending"; fi
  if [[ -n "$REC_DB" ]]; then step "database restored" "done (${REC_DB})"; else step "database restored" "pending"; fi
  if [[ "$tf_name" == "$REC_TO" ]]; then step "adopted into Terraform" "done"; else step "adopted into Terraform" "pending"; fi
  echo "  (the host identity, readiness and pin are checked by a restore run, which needs the credential)"
  exit 0
fi

# Writing instances, the static IP and Terraform state, and reading host keys,
# are the directly authenticated operator's. A role reaching here would be
# refused the host-key read after the host had already been replaced.
aws_identity_require_direct_user footbag-operator || exit 1

require_ssh_alias "$ALIAS" || exit 1
# The restored host keeps the snapshot's accounts, so a rotation since the
# snapshot does not reach it: the password it accepts is the older one.
if [[ "$MODE" == "restore" ]]; then
  echo "The restored host accepts the sudo password in force when the snapshot was" >&2
  echo "taken. If it was rotated since, give the old value kept dated in the vault notes." >&2
fi
require_operator_stdin "scripts/restore-host.sh --target ${TARGET}$([[ "$MODE" == "delete-old" ]] && printf ' --delete-old')" \
  "$ALIAS" "$TARGET" || exit 1

# How a command this run names takes the password: staging's credential file
# redirected in, and nothing on production, whose scripts ask at the terminal.
RUN_REDIRECT="< <credential file> "
[[ "$TARGET" == "production" ]] && RUN_REDIRECT=""

# hand_on <script> [args...]
# Runs a sibling script with this run's host sudo password as line 1 of its
# stdin, by a pipe and never in argv. On production the password was typed once
# for the whole run, so the call carries the handoff marker and the sibling
# takes the line as handed on rather than asking at the terminal again.
hand_on() {
  if [[ "$TARGET" == "production" ]]; then
    printf '%s\n' "$SUDO_PASS" | FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash "$@"
  else
    printf '%s\n' "$SUDO_PASS" | bash "$@"
  fi
}

# ── Reaching the restored host ───────────────────────────────────────────────

# A pin built from the keys the Lightsail API reports for NEW, at the static IP,
# in this run's private directory. It reaches the restored host before
# Terraform names it, which is what the operator's own pin, re-taken through
# scripts/install-known-hosts.sh, waits on. The host keys come from the one
# Lightsail call that returns them, which mints a host-access certificate and
# fires the break-glass alarm, so each instance's keys are read once per run and
# shared by every step that needs them.
API_PIN=""
HOST_KEY_ROWS=""
HOST_KEY_ROWS_FOR=""
# host_key_rows <instance>: sets HOST_KEY_ROWS to the instance's host keys, one
# "algorithm<TAB>key" row each, minting only when this run holds none for it.
# The response carries a private key: it is written to this run's private
# directory by the mint library, read for the public keys, and shredded at once.
# A response with no keys (an instance still starting) is not kept, so a poll
# asks again.
host_key_rows() {
  local instance="$1" response rows
  if [[ "$HOST_KEY_ROWS_FOR" == "$instance" && -n "$HOST_KEY_ROWS" ]]; then
    return 0
  fi
  HOST_KEY_ROWS=""
  HOST_KEY_ROWS_FOR=""
  response="${TMP_DIR}/access-details.json"
  host_access_mint "$AWS_BIN" footbag-restore-host "$instance" "$response" </dev/null || return 1
  rows="$(jq -r '.accessDetails.hostKeys[]? | select(.algorithm and .publicKey) | [.algorithm, .publicKey] | @tsv' "$response")" || rows=""
  shred -u -- "$response" || cr_warn "the Lightsail response for ${instance} could not be shredded; the run's private directory is removed at the end"
  [[ -n "$rows" ]] || return 1
  HOST_KEY_ROWS="$rows"
  HOST_KEY_ROWS_FOR="$instance"
}
build_api_pin() {
  local alg pub n=0
  API_PIN="$(tmp_file pin)"
  host_key_rows "$NEW" || return 1
  while IFS=$'\t' read -r alg pub; do
    [[ -n "$alg" && -n "$pub" && "$alg" != "None" ]] || continue
    printf '%s %s %s\n[%s]:2222 %s %s\n' "$SIP_ADDR" "$alg" "$pub" "$SIP_ADDR" "$alg" "$pub" >> "$API_PIN"
    n=$(( n + 1 ))
  done <<< "$HOST_KEY_ROWS"
  (( n > 0 ))
}

# on_api_pin <command...>: runs it with the host connections pinned to API_PIN.
on_api_pin() {
  local had="${FOOTBAG_KNOWN_HOSTS+set}" saved="${FOOTBAG_KNOWN_HOSTS:-}" rc=0
  export FOOTBAG_KNOWN_HOSTS="$API_PIN"
  HOST_SSH_OPTS=()
  "$@" || rc=$?
  HOST_SSH_OPTS=()
  if [[ -n "$had" ]]; then export FOOTBAG_KNOWN_HOSTS="$saved"; else unset FOOTBAG_KNOWN_HOSTS; fi
  return "$rc"
}

host_answers_quietly() { require_host_is "$ALIAS" "$TARGET" >/dev/null 2>&1; }

# A finished restore's host proving itself, through a pin built afresh from
# the API each time, so one failed read does not decide it.
finished_host_proves() { build_api_pin && on_api_pin host_proves; }

# Stops the site and the backups on the restored host, and reports it only when
# neither is running: until the real database is in place, the service would
# serve and mail from the snapshot's, and a backup would upload it.
HOLD_BODY='systemctl stop footbag-backup.timer footbag-backup.service footbag.service || true
if systemctl is-active --quiet footbag-backup.timer || systemctl is-active --quiet footbag-backup.service \
   || systemctl is-active --quiet footbag.service; then
  echo "---FOOTBAG-NOT-HELD---"
  exit 1
fi
echo "---FOOTBAG-HELD---"'
# HOST_STEP_WHY carries why a hold or release did not report done: the session's
# own last line, or its exit status, so the failure text keeps its cause.
HOST_STEP_WHY=""
host_hold() {
  local out rc=0
  HOST_STEP_WHY=""
  require_host_ssh_opts || { HOST_STEP_WHY="the pinned host key is not installed"; return 1; }
  out="$({ printf '%s\n' "$SUDO_PASS"; printf '%s\n' "$HOLD_BODY"; } \
    | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$ALIAS" 'sudo -k -S -p "" bash -s footbag-restore-hold' 2>&1)" || rc=$?
  grep -qx -- '---FOOTBAG-HELD---' <<< "$out" && return 0
  HOST_STEP_WHY="$(grep -v '^[[:space:]]*$' <<< "$out" | tail -n 1)"
  HOST_STEP_WHY="${HOST_STEP_WHY:-the session ended with exit ${rc} and no output}"
  return 1
}

# Starts the backup timer again once the real database is in place, and
# reports it only when the timer is active.
RELEASE_BODY='systemctl start footbag-backup.timer || true
systemctl is-active --quiet footbag-backup.timer && echo "---FOOTBAG-RELEASED---"'
host_release() {
  local out rc=0
  HOST_STEP_WHY=""
  require_host_ssh_opts || { HOST_STEP_WHY="the pinned host key is not installed"; return 1; }
  out="$({ printf '%s\n' "$SUDO_PASS"; printf '%s\n' "$RELEASE_BODY"; } \
    | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$ALIAS" 'sudo -k -S -p "" bash -s footbag-restore-release' 2>&1)" || rc=$?
  grep -qx -- '---FOOTBAG-RELEASED---' <<< "$out" && return 0
  HOST_STEP_WHY="$(grep -v '^[[:space:]]*$' <<< "$out" | tail -n 1)"
  HOST_STEP_WHY="${HOST_STEP_WHY:-the session ended with exit ${rc} and no output}"
  return 1
}

# ── The restored host proves itself ──────────────────────────────────────────

# host_proves: true when the host behind the alias confirms it is TARGET and
# the site reports ready. Sets PROOF_FAILURE to what failed.
PROOF_FAILURE=""
host_proves() {
  PROOF_FAILURE=""
  require_host_is "$ALIAS" "$TARGET" || { PROOF_FAILURE="identity"; return 1; }
  [[ -n "$HOST_PUBLIC_BASE_URL" ]] || { PROOF_FAILURE="address"; return 1; }
  local url="${HOST_PUBLIC_BASE_URL%/}/health/ready" code="" i
  echo "== Readiness through ${url}"
  for (( i = 1; i <= POLL_TRIES; i++ )); do
    code="$("$CURL_BIN" -sS -o /dev/null -w '%{http_code}' --max-time 10 "$url" </dev/null 2>/dev/null)" || code=""
    [[ "$code" == "200" ]] && break
    (( i < POLL_TRIES )) && sleep "$POLL_SECS"
  done
  if [[ "$code" != "200" ]]; then
    PROOF_FAILURE="the site did not report ready through ${url} (last answer: ${code:-none})"
    return 1
  fi
  echo "    ready: ${url} answered 200"
}

verify_restored_host() {
  echo "== Asking the host behind ${ALIAS} which environment it is"
  host_proves && return 0
  case "$PROOF_FAILURE" in
    identity) die "the restored host did not confirm it is ${TARGET}" ;;
    address) die "the restored host records no PUBLIC_BASE_URL, so its readiness cannot be checked" ;;
    *) die "$PROOF_FAILURE" ;;
  esac
}

# ── The snapshot's database never reached the bucket ────────────────────────

# The restored host boots on the snapshot's day-old database. The backup refuses
# to upload a database that does not continue the stored history, both on the
# timer's first run after boot and on the run the hold sets off when it stops
# the service; the database restore then declares itself, and the next backup
# uploads. This proves that outcome from the bucket, which is what a later
# database restore reads: every backup written since the new instance was
# created carries an audit row no older than the restored one's, and at least
# one was written. The old host was stopped before the new instance existed, so
# anything keyed after its creation came from the restored host, whichever
# backup the restore put back. Audit timestamps share one fixed-width UTC form,
# so they compare as text, in byte order.
LINEAGE_BODY="$(cat <<'BODY'
if ! out="$(journalctl -b --no-pager -o cat -u footbag-backup.service -u footbag.service 2>&1)"; then
  printf '%s\n' "---FOOTBAG-JOURNAL-UNREADABLE---" "${out##*$'\n'}"
  exit 1
fi
n="$(grep -c -F 'does not continue the stored history' <<< "$out")" || [[ $? == 1 ]]
echo "---FOOTBAG-REFUSALS-${n}---"
BODY
)"

# lineage_refusals: sets REFUSALS to how many backup runs on the restored host,
# since it booted, refused its database; empty, with REFUSALS_WHY, when the
# journal could not be read.
REFUSALS="" REFUSALS_WHY=""
lineage_refusals() {
  local out
  REFUSALS="" REFUSALS_WHY=""
  require_host_ssh_opts || { REFUSALS_WHY="the host could not be reached"; return 0; }
  out="$({ printf '%s\n' "$SUDO_PASS"; printf '%s\n' "$LINEAGE_BODY"; } \
    | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$ALIAS" 'sudo -k -S -p "" bash -s footbag-restore-lineage')" || true
  if [[ "$out" =~ ---FOOTBAG-REFUSALS-([0-9]+)--- ]]; then
    REFUSALS="${BASH_REMATCH[1]}"
  elif grep -qx -- '---FOOTBAG-JOURNAL-UNREADABLE---' <<< "$out"; then
    REFUSALS_WHY="the journal could not be read: $(tail -n 1 <<< "$out")"
  else
    REFUSALS_WHY="the host gave no answer to the journal read"
  fi
  return 0
}

# backups_after <bucket> <prefix>: prints the keys under <prefix>/ written after
# the restored backup, one per line. Keys carry their UTC time and sort by it.
# AFTER_KEY is the key a backup taken the moment the new instance was created
# would carry, set by prove_lineage: the old host was stopped before then, so
# every key after it in any generation came from the restored host.
AFTER_KEY=""
backups_after() {
  local keys
  keys="$("$AWS_BIN" s3api list-objects-v2 --bucket "$1" --prefix "$2/" \
    --start-after "$2/${AFTER_KEY}" --region "$REGION" \
    --query 'Contents[].Key' --output text </dev/null)" || return 1
  [[ "$keys" == "None" ]] && return 0
  tr '\t' '\n' <<< "$keys" | { grep -E '\.db\.gz$' || [[ $? == 1 ]]; }
}

# lineage_of <bucket> <key>: prints "<audit id><TAB><audit time>" as the backup
# recorded them when it was uploaded.
lineage_of() {
  "$AWS_BIN" s3api head-object --bucket "$1" --key "$2" --region "$REGION" \
    --query '[Metadata."audit-newest-id", Metadata."audit-newest-at"]' --output text </dev/null
}

LINEAGE_TS_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$'

prove_lineage() {
  local bucket meta ref_id ref_at prefix keys key id at uploaded=0 stale=0 failed=0
  echo "== The snapshot's database never reached the bucket"
  if [[ -z "$REC_DB" ]]; then
    cr_unproved "that the snapshot's database never reached the bucket: this restore records no database restored onto ${NEW}"
    return 0
  fi
  bucket="$(tf_output snapshots_bucket_name)"
  # Audit times are compared as text, byte by byte, whatever the locale.
  local LC_ALL=C created created_epoch ref_key="" try out
  if ! created="$(aws_ls get-instance --instance-name "$NEW" --query 'instance.createdAt' --output text 2>&1)"; then
    cr_error "could not read when ${NEW} was created, so its uploads cannot be told from the old host's: ${created##*$'\n'}"
    return 0
  fi
  if [[ "$created" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then created_epoch="${created%%.*}"
  elif ! created_epoch="$(date -u -d "$created" +%s 2>/dev/null)"; then
    cr_error "could not read ${NEW}'s creation time '${created}', so its uploads cannot be told from the old host's"
    return 0
  fi
  AFTER_KEY="$(date -u -d "@${created_epoch}" +%Y/%m/%d/footbag-%Y%m%dT%H%M%SZ)"
  # The restored backup's own record. A resumed run can come after it has aged
  # out of its generation, so the copies promoted from it are read next; one
  # that is gone everywhere leaves the judgement unproved, while a read that
  # fails for any other reason is an error.
  for try in "$REC_DB" "hourly/${REC_DB#*/}" "daily/${REC_DB#*/}"; do
    if out="$(lineage_of "$bucket" "$try" 2>&1)"; then
      meta="$out" ref_key="$try"
      break
    fi
    if [[ "$out" != *"404"* && "$out" != *"Not Found"* && "$out" != *"NoSuchKey"* ]]; then
      cr_error "could not read the lineage record of ${try} in ${bucket}, so the restored host's uploads cannot be judged: ${out##*$'\n'}"
      return 0
    fi
  done
  if [[ -z "$ref_key" ]]; then
    cr_unproved "that the snapshot's database never reached the bucket: ${REC_DB} has aged out of every generation, so there is no record to judge later uploads against"
    return 0
  fi
  IFS=$'\t' read -r ref_id ref_at <<< "$meta"
  if [[ ! "$ref_at" =~ $LINEAGE_TS_RE ]]; then
    cr_unproved "that the snapshot's database never reached the bucket: ${REC_DB} carries no lineage record to judge later uploads against"
    return 0
  fi
  echo "    the restored backup ${REC_DB} records audit row ${ref_id} (${ref_at}), read from ${ref_key}"

  # The first upload after the release comes on the timer's next run, within
  # its five-minute interval.
  routine_upload_seen() { [[ -n "$(backups_after "$bucket" routine)" ]]; }
  poll_until routine_upload_seen || uploaded=-1

  for prefix in routine hourly daily; do
    if ! keys="$(backups_after "$bucket" "$prefix")"; then
      cr_error "could not list ${prefix}/ in ${bucket}, so the restored host's uploads there cannot be judged"
      failed=1
      continue
    fi
    while IFS= read -r key; do
      [[ -n "$key" ]] || continue
      if ! meta="$(lineage_of "$bucket" "$key")"; then
        cr_error "could not read the lineage record of ${key}, so whether it holds the snapshot's database is unknown"
        failed=1
        continue
      fi
      IFS=$'\t' read -r id at <<< "$meta"
      if [[ ! "$at" =~ $LINEAGE_TS_RE ]]; then
        cr_error "${key} was written since ${NEW} was created and carries no lineage record, so whether it holds the snapshot's database is unknown"
        failed=1
      elif [[ "$at" < "$ref_at" ]]; then
        cr_error "${key} holds the snapshot's database: its newest audit row ${id} (${at}) is older than the restored backup's (${ref_at}). A database restore that takes the newest backup would bring the stale database back."
        stale=1
      else
        [[ "$prefix" == routine ]] && (( uploaded >= 0 )) && uploaded=$(( uploaded + 1 ))
      fi
    done <<< "$keys"
  done

  if (( uploaded < 0 )); then
    cr_error "no backup reached ${bucket} after the database restore, so backups on ${NEW} are not resuming"
  elif (( uploaded == 0 )); then
    (( failed )) || cr_error "no backup that continues the restored database reached ${bucket}, so backups on ${NEW} are not resuming"
  else
    echo "    ${uploaded} backup(s) after the restore continue it"
    (( stale || failed )) || cr_proved "every backup written since ${NEW} was created continues ${REC_DB}, and backups on ${NEW} resumed"
  fi

  lineage_refusals
  if [[ -z "$REFUSALS" ]]; then
    cr_unproved "that the backup refused the snapshot's database on ${NEW}: ${REFUSALS_WHY}"
  elif (( REFUSALS == 0 )); then
    cr_unproved "that the backup refused the snapshot's database on ${NEW}: its journal since boot shows no refused run, so no backup ran on it before the hold"
  else
    echo "    ${REFUSALS} backup run(s) on ${NEW} refused the snapshot's database"
    cr_proved "the backup on ${NEW} refused the snapshot's database ${REFUSALS} time(s) before the restore"
  fi
  return 0
}

# ── --delete-old ─────────────────────────────────────────────────────────────

# The host backs its database up as it stops, but that backup's failure does
# not hold up the stop, so whether it landed is read from the bucket: a routine/
# key stamped at or after the time the stop was asked for (the tag on the old
# instance) and before the new instance was created, since every key after that
# came from the restored host. Sets SHUTDOWN_BACKUP to the first such key, or
# leaves it empty with SHUTDOWN_WHY saying why none counts. A read that fails is
# a refusal, never taken for an absent backup.
SHUTDOWN_BACKUP="" SHUTDOWN_WHY=""
find_shutdown_backup() {
  local LC_ALL=C stop created created_epoch before bucket keys k stamp
  SHUTDOWN_BACKUP="" SHUTDOWN_WHY=""
  stop="$(aws_ls get-instance --instance-name "$OLD" \
    --query "instance.tags[?key=='${TAG_STOP_REQUESTED}'].value|[0]" --output text 2>&1)" \
    || die "could not read when ${OLD}'s stop was asked for, so whether its last writes reached the bucket is unknown; nothing was deleted: ${stop##*$'\n'}"
  if [[ ! "$stop" =~ ^[0-9]{8}T[0-9]{6}Z$ ]]; then
    SHUTDOWN_WHY="${OLD} records no time its stop was asked for"
    return 0
  fi
  created="$(aws_ls get-instance --instance-name "$NEW" --query 'instance.createdAt' --output text 2>&1)" \
    || die "could not read when ${NEW} was created, so its uploads cannot be told from ${OLD}'s; nothing was deleted: ${created##*$'\n'}"
  if [[ "$created" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then created_epoch="${created%%.*}"
  elif ! created_epoch="$(date -u -d "$created" +%s 2>/dev/null)"; then
    die "could not read ${NEW}'s creation time '${created}', so its uploads cannot be told from ${OLD}'s; nothing was deleted"
  fi
  before="$(date -u -d "@${created_epoch}" +%Y%m%dT%H%M%SZ)"
  bucket="$(tf_output snapshots_bucket_name)"
  # Keys carry their UTC time and sort by it, so the listing starts at the stop.
  keys="$("$AWS_BIN" s3api list-objects-v2 --bucket "$bucket" --prefix "routine/" \
    --start-after "routine/${stop:0:4}/${stop:4:2}/${stop:6:2}/footbag-${stop}" --region "$REGION" \
    --query 'Contents[].Key' --output text </dev/null 2>&1)" \
    || die "could not list routine/ in ${bucket}, so whether ${OLD}'s last writes reached it is unknown; nothing was deleted: ${keys##*$'\n'}"
  for k in $(tr '\t' '\n' <<< "$keys"); do
    [[ "$k" =~ ^routine/[0-9]{4}/[0-9]{2}/[0-9]{2}/footbag-([0-9]{8}T[0-9]{6}Z)\.db\.gz$ ]] || continue
    stamp="${BASH_REMATCH[1]}"
    if [[ ! "$stamp" < "$stop" && "$stamp" < "$before" ]]; then
      SHUTDOWN_BACKUP="$k"
      return 0
    fi
  done
  SHUTDOWN_WHY="no backup in ${bucket} is stamped between the stop asked for at ${stop} and ${NEW}'s creation at ${before}"
  return 0
}

# snapshot_state <name>: the state Lightsail reports for an instance snapshot,
# None when it holds none of that name.
snapshot_state() {
  aws_ls get-instance-snapshots --query "instanceSnapshots[?name=='$1'].state|[0]" --output text
}

# The stopped old instance kept as an instance snapshot before it is deleted,
# when the bucket does not prove its last writes. Named for the restore, so a
# re-run waits on the one already taken rather than taking another.
keep_old_as_snapshot() {
  local name="$1" state
  state="$(snapshot_state "$name")" || die "could not read the snapshot ${name}; ${OLD} was not deleted"
  if [[ "$state" == "None" || -z "$state" ]]; then
    echo "== Snapshot ${name} of the stopped ${OLD}, before it is deleted"
    aws_ls create-instance-snapshot --instance-name "$OLD" --instance-snapshot-name "$name" >/dev/null \
      || die "the snapshot ${name} of ${OLD} was refused, and it is the only copy of what ${OLD} wrote after its last backup; ${OLD} was not deleted"
  else
    echo "    snapshot ${name} of ${OLD} already taken (${state})"
  fi
  pre_delete_available() {
    local s
    s="$(snapshot_state "$name")" || return 1
    [[ "$s" == "error" ]] && die "the snapshot ${name} of ${OLD} failed; ${OLD} was not deleted. Delete the failed snapshot in Lightsail and run again"
    [[ "$s" == "available" ]]
  }
  poll_until pre_delete_available || die "gave up waiting for the snapshot ${name} of ${OLD}; ${OLD} was not deleted"
  echo "    snapshot ${name}: available"
  cr_proved "what ${OLD} wrote after its last backup is kept in the instance snapshot ${name}, taken of it stopped, before it was deleted"
}

if [[ "$MODE" == "delete-old" ]]; then
  find_record || die "no restore is open for ${TARGET}, so there is no old instance to delete"
  OLD="$REC_FROM"
  NEW="$REC_TO"
  tf_name="$(tf_output lightsail_instance_name)"
  static_ip_row
  [[ "$tf_name" == "$NEW" ]] || die "Terraform still names ${tf_name}, not ${NEW}; finish the restore first (run without --delete-old)"
  [[ "$SIP_TO" == "$NEW" ]] || die "the static IP is on ${SIP_TO:-nothing}, not ${NEW}; finish the restore first"
  [[ "$OLD" != "$NEW" ]] || die "the record names the same instance twice; refusing"
  if instance_row "$OLD"; then
    [[ "$I_STATE" == "stopped" ]] || die "${OLD} is ${I_STATE}, not stopped; a restore leaves it stopped, so something else started it. Refusing to delete it."
    verify_restored_host
    find_shutdown_backup
    PRE_DELETE_SNAP="${REC_NAME/-pre-restore-/-pre-delete-}"
    if [[ -n "$SHUTDOWN_BACKUP" ]]; then
      echo "    ${OLD}'s last backup, newer than its stop, is in the bucket: ${SHUTDOWN_BACKUP}"
    else
      echo "    ${SHUTDOWN_WHY}, so what ${OLD} wrote after its last backup is only on its disk"
    fi
    echo ""
    echo "About to DELETE the instance ${OLD} (${TARGET}), which the restore replaced."
    echo "  The restored host ${NEW} holds the static IP and is the one Terraform manages,"
    echo "  and it has just confirmed it is ${TARGET} and reported ready."
    if [[ -z "$SHUTDOWN_BACKUP" ]]; then
      echo "  First a snapshot ${PRE_DELETE_SNAP} of the stopped ${OLD} is taken and waited"
      echo "  on, and nothing is deleted unless it completes."
    fi
    echo "  Lightsail deletes the old instance's automatic snapshots with it. The manual"
    echo "  snapshot ${REC_NAME} taken before the restore is kept."
    echo "  Thirty days after the restore is proven, scripts/prune-host-snapshots.sh"
    echo "  deletes the manual ones."
    echo "  This cannot be undone."
    echo ""
    confirm_from_tty "Type 'APPLY' to delete ${OLD}: " "APPLY" || die "not confirmed; nothing was deleted"
    [[ -n "$SHUTDOWN_BACKUP" ]] || keep_old_as_snapshot "$PRE_DELETE_SNAP"
    # Lightsail refuses to delete an instance that still carries an add-on,
    # and every instance here carries the automatic-snapshot add-on, so the
    # delete removes it too; that is the loss of its automatic snapshots the
    # confirmation above states.
    aws_ls delete-instance --instance-name "$OLD" --force-delete-add-ons >/dev/null || die "the delete of ${OLD} was refused"
    gone() { ! instance_row "$OLD"; }
    poll "${OLD} to be deleted" gone
    echo "    ${OLD} is gone"
  else
    echo "    ${OLD} is already deleted"
  fi
  aws_ls tag-resource --resource-name "$REC_NAME" --tags "key=${TAG_STATE},value=closed" >/dev/null \
    || die "${OLD} is deleted but the record ${REC_NAME} could not be closed; re-run --delete-old to close it"
  echo ""
  echo "== restore of ${TARGET} closed: ${NEW} is the host; ${OLD} deleted =="
  exit 0
fi

# ── A restore: start one, pick up the open one, or replace a lost one ───────

# A restore replaces the serving host and the database members write to, so on
# a live production it runs only as a deliberate recovery: the operator passes
# --live-recovery, and the readiness sitting never does. Anything but the
# marker's exact "false" without the flag is refused, an unreadable marker
# included, since whether members are writing is then unknown.
if [[ "$TARGET" == "production" ]]; then
  live_param="/footbag/production/app/production_live"
  live_value="$("$AWS_BIN" ssm get-parameter --name "$live_param" --region "$REGION" \
    --query Parameter.Value --output text </dev/null 2>&1)" \
    || die "REFUSING: could not read ${live_param} (${live_value##*$'\n'}), so whether production is live is unknown. Nothing was changed."
  if [[ "$live_value" != "false" ]]; then
    (( LIVE_RECOVERY )) \
      || die "REFUSING: production is live (${live_param} reads ${live_value}), and this restore replaces the database members are writing to. For a real recovery of live production, run it again with --live-recovery. Nothing was changed."
    echo "Production is live: restoring under --live-recovery."
  fi
fi

RESUMING=0
SUPERSEDED_REC=""
SUPERSEDED_FROM=""
if find_record; then
  RESUMING=1
  rec_tf="$(tf_output lightsail_instance_name)"
  static_ip_row
  if [[ "$rec_tf" == "$REC_TO" && "$SIP_TO" == "$REC_TO" ]]; then
    # A finished restore whose host no longer proves itself is a second loss,
    # not a restore to resume: its old instance cannot come back into use and
    # its new one is the host now lost. The proof uses a pin built from the
    # API, so a stale operator pin is not mistaken for a lost host.
    NEW="$REC_TO"
    echo "== The open restore ${REC_FROM} -> ${REC_TO} is complete; asking ${REC_TO} to prove itself"
    # Asked six times, a poll interval apart, before the host is called lost, so
    # a dropped session or a slow API answer on a re-run does not start a
    # second restore of a host that is fine.
    proves=0
    for (( try = 1; try <= 6; try++ )); do
      if finished_host_proves; then proves=1; break; fi
      (( try < 6 )) && sleep "$POLL_SECS"
    done
    if (( ! proves )); then
      echo "    ${REC_TO} does not prove itself, so it is treated as lost and restored in its turn."
      SUPERSEDED_REC="$REC_NAME"
      SUPERSEDED_FROM="$REC_FROM"
      RESUMING=0
    fi
  fi
fi

if (( RESUMING )); then
  [[ -z "$RESTORE_DATE" || "$RESTORE_DATE" == "$REC_SOURCE" ]] \
    || die "a restore from $(source_label "$REC_SOURCE") is already open; --restore-date ${RESTORE_DATE} cannot change it"
  [[ -z "$INSTANCE_SNAPSHOT" || "$INSTANCE_SNAPSHOT" == "$REC_SOURCE" ]] \
    || die "a restore from $(source_label "$REC_SOURCE") is already open; --instance-snapshot ${INSTANCE_SNAPSHOT} cannot change it"
  [[ -z "$DB_SNAPSHOT" || -z "$REC_BACKUP" || "$DB_SNAPSHOT" == "$REC_BACKUP" ]] \
    || die "the open restore records the last backup ${REC_BACKUP}; --db-snapshot ${DB_SNAPSHOT} cannot change it"
  OLD="$REC_FROM"
  NEW="$REC_TO"
  # The source the record names, whichever kind it is, so a resumed run builds
  # from the snapshot the first run chose and not from today's newest.
  SOURCE_DATE="$REC_SOURCE"
  STARTED="$REC_STARTED"
  echo "== Resuming the open restore of ${TARGET}: ${OLD} -> ${NEW}, from $(source_label "$SOURCE_DATE")"
  echo "    $(elapsed_line "$STARTED")"
  echo ""
  echo "About to continue the restore of ${TARGET}. Whatever is not yet done of:"
  echo "  stop ${OLD}; create ${NEW} from $(source_label "$SOURCE_DATE");"
  echo "  copy the firewall without port ${ORIGIN_PORT}; move ${STATIC_IP_NAME} to ${NEW};"
  echo "  hold its service and backups and restore the last real backup onto it;"
  echo "  adopt ${NEW} into Terraform (values file, state, import through"
  echo "  scripts/terraform-apply.sh, which opens port ${ORIGIN_PORT}); re-take the pin."
  echo "  ${OLD} is stopped, never deleted."
  echo ""
  confirm_from_tty "Type 'APPLY' to continue the restore of ${TARGET}: " "APPLY" || die "not confirmed; nothing was changed"
else
  OLD="$(tf_output lightsail_instance_name)"
  [[ "$OLD" =~ $NAME_PATTERN ]] || die "Terraform names '${OLD}' as the ${TARGET} instance, which is not a name this environment's host carries"
  instance_row "$OLD" || die "${OLD}, the instance Terraform names, does not exist; there is nothing whose automatic snapshot can be restored"
  static_ip_row
  [[ "$SIP_ATTACHED" == "True" && "$SIP_TO" == "$OLD" ]] \
    || die "the static IP ${STATIC_IP_NAME} is on '${SIP_TO:-nothing}', not ${OLD} as Terraform says; reconcile that before restoring"

  if [[ -n "$INSTANCE_SNAPSHOT" ]]; then
    # A named instance snapshot, checked before anything is changed: Lightsail
    # holds it, it is complete, it was taken of an instance this environment's
    # host is named for, and its name is one a step or a replacement mints for
    # the snapshot it takes of that instance first.
    snap_err="$(tmp_file snapshot-err)"
    snap_row="$(aws_ls get-instance-snapshot --instance-snapshot-name "$INSTANCE_SNAPSHOT" \
      --query 'instanceSnapshot.[state,fromInstanceName,createdAt]' --output text 2>"$snap_err")" \
      || die "could not read the instance snapshot '${INSTANCE_SNAPSHOT}' from Lightsail: $(tail -n 1 "$snap_err")"
    IFS=$'\t' read -r snap_state snap_from created <<< "$snap_row"
    [[ "$snap_from" =~ $NAME_PATTERN ]] \
      || die "the instance snapshot ${INSTANCE_SNAPSHOT} was taken of '${snap_from:-unknown}', which is not a name the ${TARGET} host carries"
    [[ "$INSTANCE_SNAPSHOT" == "${snap_from}-pre-step-"* || "$INSTANCE_SNAPSHOT" == "${snap_from}-pre-replace-"* ]] \
      || die "'${INSTANCE_SNAPSHOT}' is not a name a step (${snap_from}-pre-step-...) or a replacement (${snap_from}-pre-replace-...) gives the snapshot it takes first"
    [[ "$snap_state" == "available" ]] \
      || die "the instance snapshot ${INSTANCE_SNAPSHOT} is '${snap_state:-unknown}', not available"
    if [[ "$created" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then source_epoch="${created%%.*}"
    else source_epoch="$(date -u -d "$created" +%s)" || die "could not read the time of ${INSTANCE_SNAPSHOT} ('${created}')"; fi
    SOURCE_DATE="$INSTANCE_SNAPSHOT"
  else
    listing="$(aws_ls get-auto-snapshots --resource-name "$OLD" \
      --query 'autoSnapshots[].[date,createdAt,status]' --output text)" \
      || die "could not read the automatic snapshots of ${OLD}; is the snapshot add-on enabled?"
    SOURCE_DATE="" source_epoch=""
    while IFS=$'\t' read -r d created status; do
      [[ -n "${d:-}" && "$d" != "None" && "$status" == "Success" ]] || continue
      [[ -z "$RESTORE_DATE" || "$d" == "$RESTORE_DATE" ]] || continue
      if [[ "$created" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then e="${created%%.*}"
      else e="$(date -u -d "$created" +%s 2>/dev/null)" || die "could not read snapshot time '${created}'"; fi
      if [[ -z "$source_epoch" ]] || (( e > source_epoch )); then SOURCE_DATE="$d"; source_epoch="$e"; fi
    done <<< "$listing"
    if [[ -z "$SOURCE_DATE" ]]; then
      [[ -n "$RESTORE_DATE" ]] && die "${OLD} has no successful automatic snapshot dated ${RESTORE_DATE}"
      die "${OLD} has no successful automatic snapshot, so there is nothing to restore from"
    fi
  fi
  # On production the restored host boots with the environment file its
  # snapshot carries, so until the restore holds it, minutes later, its worker
  # sends with whatever the email switch read when the snapshot was taken, from
  # the snapshot's day-old outbox: mail members were already sent. So the
  # restore goes ahead only while the switch reads dark and has not changed
  # since before the snapshot. Below production the mail adapter is a stub
  # whatever the switch says.
  if [[ "$TARGET" == "production" ]]; then
    email_param="/footbag/production/app/email_send_armed"
    email_row="$("$AWS_BIN" ssm get-parameter --name "$email_param" --region "$REGION" \
      --query 'Parameter.[Value,LastModifiedDate]' --output text </dev/null 2>&1)" \
      || die "could not read ${email_param}, so whether the restored host could resend mail is unknown: ${email_row##*$'\n'}"
    IFS=$'\t' read -r email_value email_changed <<< "$email_row"
    [[ "$email_value" == "dark" ]] \
      || die "the production email switch reads '${email_value}', not dark: the restored host would send from the snapshot's outbox before the restore holds it. Disarm it with scripts/arming.sh --target production --switch email --state dark, wait for the next automatic snapshot, and run again."
    if [[ "$email_changed" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then email_epoch="${email_changed%%.*}"
    else email_epoch="$(date -u -d "$email_changed" +%s 2>/dev/null)" \
      || die "could not read when ${email_param} last changed ('${email_changed}')"; fi
    (( email_epoch < source_epoch )) \
      || die "the production email switch last changed at ${email_changed}, after $(source_label "$SOURCE_DATE") was taken, so the host it holds may still be armed. Wait for the next automatic snapshot and run again."
    echo "    production email reads dark, and has since before $(source_label "$SOURCE_DATE")"
  fi
  STARTED="$(now_epoch)"
  age=$(( STARTED - source_epoch ))
  STAMP="$(date -u -d "@${STARTED}" +%Y%m%d%H%M)"
  NEW="${CANON}-r${STAMP}"
  [[ "$NEW" != "$OLD" ]] || die "${OLD} was itself made this minute; wait a minute and run again"
  REC_NAME="${OLD}-pre-restore-${STAMP}"

  echo ""
  echo "About to RESTORE the ${TARGET} host from $(source_label "$SOURCE_DATE")."
  if [[ -n "$SUPERSEDED_REC" ]]; then
    echo "  ${OLD} is the host an earlier restore made, and it no longer proves itself."
    echo "  That restore's record ${SUPERSEDED_REC} is marked superseded; ${SUPERSEDED_FROM},"
    echo "  the instance it replaced, stays stopped and is not deleted by this restore's"
    echo "  --delete-old."
  fi
  echo "  current instance:   ${OLD} (${I_STATE}, ${I_BUNDLE}, ${I_AZ})"
  echo "  restore from:       $(source_label "$SOURCE_DATE"), $(( age / 3600 ))h $(( age % 3600 / 60 ))m old"
  (( age > STALE_SNAPSHOT_SECS )) && echo "                      OLDER THAN A DAY: the host state it carries is that old."
  echo "  new instance:       ${NEW}"
  echo "  first, a manual snapshot of ${OLD}: ${REC_NAME}"
  echo "  then ${OLD} is STOPPED (the site is down until ${NEW} answers), never deleted;"
  echo "  the firewall is copied to ${NEW} without port ${ORIGIN_PORT}; ${STATIC_IP_NAME} moves to ${NEW};"
  echo "  its service and backups are held and the last real database backup is restored"
  echo "  onto it with scripts/restore-db.sh, which asks for its own APPLY;"
  echo "  ${VALUES_FILE} gets lightsail_instance_name = \"${NEW}\"; ${TF_INSTANCE} and"
  echo "  ${TF_PORTS} leave Terraform state (nothing is destroyed) and ${NEW} is imported"
  echo "  through scripts/terraform-apply.sh, which opens port ${ORIGIN_PORT}; the host-key"
  echo "  pin is re-taken. The restored host's keys are read from Lightsail once by this run"
  echo "  and once by the pin installer; each read fires the break-glass alarm, attributed"
  echo "  to footbag-restore-host and footbag-install-known-hosts."
  echo ""
  confirm_from_tty "Type 'APPLY' to restore ${TARGET}: " "APPLY" || die "not confirmed; nothing was changed"

  if [[ -n "$SUPERSEDED_REC" ]]; then
    aws_ls tag-resource --resource-name "$SUPERSEDED_REC" --tags "key=${TAG_STATE},value=superseded" >/dev/null \
      || die "the record ${SUPERSEDED_REC} could not be marked superseded; nothing else was changed"
    echo "    ${SUPERSEDED_REC} marked superseded"
  fi
  echo "== Step 2: manual snapshot ${REC_NAME} of ${OLD}"
  aws_ls create-instance-snapshot --instance-name "$OLD" --instance-snapshot-name "$REC_NAME" \
    --tags "key=${TAG_STATE},value=open" "key=${TAG_TO},value=${NEW}" \
           "key=${TAG_SOURCE},value=${SOURCE_DATE}" "key=${TAG_STARTED},value=${STARTED}" >/dev/null \
    || die "the manual snapshot of ${OLD} was refused; nothing else was changed"
fi

# ── Step 2: the manual snapshot is available ─────────────────────────────────

find_record || die "the restore record ${REC_NAME} cannot be read back"
case "$REC_SNAP_STATE" in
  available) echo "    manual snapshot ${REC_NAME}: available" ;;
  error) die "the manual snapshot ${REC_NAME} failed. Nothing after it was done; delete it in Lightsail and run again" ;;
  *) poll "the manual snapshot ${REC_NAME}" snapshot_available; echo "    manual snapshot ${REC_NAME}: available" ;;
esac

# ── Step 3: the old instance stopped, its last backup recorded ──────────────

echo "== Step 3: stop ${OLD}"
new_exists=0
instance_row "$NEW" && new_exists=1
if ! instance_row "$OLD"; then
  die "${OLD} no longer exists, and its automatic snapshots went with it; this restore cannot continue"
fi
STOPPED_AT="$STARTED"
if [[ "$I_STATE" == "stopped" ]]; then
  echo "    ${OLD} is already stopped"
else
  if [[ "$I_STATE" != "stopping" ]]; then
    stop_stamp="$(date -u -d "@$(now_epoch)" +%Y%m%dT%H%M%SZ)"
    aws_ls tag-resource --resource-name "$OLD" --tags "key=${TAG_STOP_REQUESTED},value=${stop_stamp}" >/dev/null \
      || die "could not record on ${OLD} when its stop was asked for; it was not stopped"
    aws_ls stop-instance --instance-name "$OLD" >/dev/null || die "the stop of ${OLD} was refused"
  fi
  if ! poll_until instance_is "$OLD" stopped; then
    instance_row "$OLD" || die "${OLD} vanished while stopping"
    [[ "$I_STATE" == "stopping" ]] || die "gave up waiting for ${OLD} to stop; it is ${I_STATE}"
    echo ""
    echo "${OLD} has been stopping for longer than this run waits. Lightsail's"
    echo "  stop-instance --force stops an instance stuck in that state. Nothing after the"
    echo "  stop has been done: no instance has been created and the static IP has not moved."
    echo ""
    confirm_from_tty "Type 'APPLY' to force the stop of ${OLD}: " "APPLY" \
      || die "not confirmed; ${OLD} is still stopping and nothing after the stop was done. Run again to keep waiting or to force it"
    aws_ls stop-instance --instance-name "$OLD" --force >/dev/null || die "the forced stop of ${OLD} was refused"
    poll "${OLD} to stop after the forced stop" instance_is "$OLD" stopped
  fi
  STOPPED_AT="$(now_epoch)"
  echo "    ${OLD} stopped"
fi
if [[ -z "$REC_BACKUP" ]]; then
  key=""
  if [[ -n "$DB_SNAPSHOT" ]]; then
    key="$DB_SNAPSHOT"
  elif (( new_exists )); then
    cr_warn "${NEW} already exists and no last backup of ${OLD} was recorded, so the newest backup in the bucket may be the restored host's own stale database."
  else
    bucket="$(tf_output snapshots_bucket_name)"
    day="$(date -u -d "@$(now_epoch)" +%Y/%m/%d)"
    prev="$(date -u -d "@$(( $(now_epoch) - 86400 ))" +%Y/%m/%d)"
    # Newest by the time the backup names in its key, as the database restore
    # orders them: an object's upload time is rewritten by any copy of it.
    for prefix in "routine/${day}/" "routine/${prev}/"; do
      key="$("$AWS_BIN" s3api list-objects-v2 --bucket "$bucket" --prefix "$prefix" --region "$REGION" \
        --query 'sort_by(Contents || `[]`, &Key)[-1].Key' --output text </dev/null)" \
        || die "could not list ${prefix} in ${bucket}"
      [[ -n "$key" && "$key" != "None" ]] && break
      key=""
    done
    [[ -n "$key" ]] || cr_warn "no database backup from the last two days is in ${bucket}."
  fi
  if [[ -n "$key" && ! "$key" =~ $BACKUP_KEY_RE ]]; then
    die "the newest object listed in ${bucket} is not a backup key ('${key}'), so it is not restored"
  fi
  if [[ -n "$key" ]]; then
    aws_ls tag-resource --resource-name "$REC_NAME" --tags "key=${TAG_BACKUP},value=${key}" >/dev/null \
      || die "could not record the last backup ${key} on ${REC_NAME}"
    REC_BACKUP="$key"
  fi
fi
[[ -n "$REC_BACKUP" ]] && report_backup_age "$REC_BACKUP" "$STOPPED_AT"

# Whether Terraform already manages the new instance. Once it does, the
# firewall and the database are past the steps that keep the host off the
# public path, and are not taken again.
tf_now="$(tf_output lightsail_instance_name)"
ADOPTED=0
[[ "$tf_now" == "$NEW" ]] && ADOPTED=1

# ── Step 4: the new instance, from the recorded source ──────────────────────

echo "== Step 4: create ${NEW} from $(source_label "$SOURCE_DATE")"
if instance_row "$NEW"; then
  echo "    ${NEW} already exists (${I_STATE})"
else
  instance_row "$OLD" || die "${OLD} vanished during the run"
  addons=()
  [[ -n "$I_SNAPTIME" && "$I_SNAPTIME" != "None" ]] \
    && addons=(--add-ons "addOnType=AutoSnapshot,autoSnapshotAddOnRequest={snapshotTimeOfDay=${I_SNAPTIME}}")
  # An automatic snapshot is named by the instance it belongs to and its date;
  # an instance snapshot by its own name.
  if is_date_source "$SOURCE_DATE"; then
    source_args=(--source-instance-name "$OLD" --restore-date "$SOURCE_DATE")
  else
    source_args=(--instance-snapshot-name "$SOURCE_DATE")
  fi
  CREATED_NEW=1
  # The tags the tree gives everything it manages (its providers' default tags,
  # with environment = the target the tree is pinned to) and the instance's own,
  # so the dev-and-tester role's tag conditions apply to it from creation rather
  # than from the adoption apply.
  aws_ls create-instances-from-snapshot --instance-names "$NEW" --availability-zone "$I_AZ" \
    "${source_args[@]}" --bundle-id "$I_BUNDLE" \
    --key-pair-name "$I_KEY" --ip-address-type "$I_IPTYPE" ${addons[@]+"${addons[@]}"} \
    --tags "key=Project,value=footbag-platform" "key=Environment,value=${TARGET}" \
           "key=ManagedBy,value=terraform" "key=Role,value=web" >/dev/null \
    || { CREATED_NEW=0; die "the create of ${NEW} was refused; ${OLD} is stopped: start it with bash scripts/host-cold-restart.sh --target ${TARGET} to serve again"; }
fi

# ── Step 5: the firewall, without the origin port ────────────────────────────

echo "== Step 5: firewall of ${OLD} onto ${NEW}, without port ${ORIGIN_PORT}"
if (( ADOPTED )); then
  echo "    Terraform manages the firewall of ${NEW}"
else
  full_ports="$(port_states "$OLD")" || die "could not read the firewall of ${OLD}"
  [[ "$full_ports" != "[]" ]] || die "${OLD} reads back no firewall rules, so there is nothing safe to copy"
  closed_ports="$(without_origin <<< "$full_ports")"
  [[ "$closed_ports" != "[]" ]] || die "${OLD} has no firewall rule but the origin port, so there is no SSH rule to copy"
  have_ports="$(port_states "$NEW")" || die "could not read the firewall of ${NEW}"
  if [[ "$have_ports" == "$closed_ports" ]]; then
    echo "    ${NEW} already carries the firewall of ${OLD} without port ${ORIGIN_PORT}"
  elif [[ -n "$REC_DB" && "$have_ports" == "$full_ports" ]]; then
    echo "    ${NEW} carries the whole firewall of ${OLD}; its database is already restored"
  else
    # A snapshot-built instance boots on the provider's default firewall, and
    # the write is retried until Lightsail accepts it on the new instance,
    # which may refuse it while the instance is still being created.
    write_closed_ports() {
      aws_ls put-instance-public-ports --instance-name "$NEW" --port-infos "$closed_ports" >/dev/null 2>&1
    }
    poll "Lightsail to accept a firewall write on ${NEW}" write_closed_ports
    have_ports="$(port_states "$NEW")" || die "could not read the firewall of ${NEW} back"
    [[ "$have_ports" == "$closed_ports" ]] || die "the firewall of ${NEW} does not read back as the one copied from ${OLD}"
    echo "    copied without port ${ORIGIN_PORT} and read back"
  fi
fi
poll "${NEW} to be running" instance_is "$NEW" running
echo "    ${NEW} running"

# ── Step 6: the static IP ────────────────────────────────────────────────────

echo "== Step 6: move ${STATIC_IP_NAME} to ${NEW}"
static_ip_row
if [[ "$SIP_TO" == "$NEW" ]]; then
  echo "    already on ${NEW}"
else
  if [[ "$SIP_ATTACHED" == "True" ]]; then
    [[ "$SIP_TO" == "$OLD" ]] || die "the static IP is on ${SIP_TO}, neither ${OLD} nor ${NEW}; refusing to move it"
    aws_ls detach-static-ip --static-ip-name "$STATIC_IP_NAME" >/dev/null || die "the detach of ${STATIC_IP_NAME} was refused"
  fi
  aws_ls attach-static-ip --static-ip-name "$STATIC_IP_NAME" --instance-name "$NEW" >/dev/null \
    || die "the attach of ${STATIC_IP_NAME} to ${NEW} was refused; it is detached. Run again to attach it"
  static_ip_row
  [[ "$SIP_TO" == "$NEW" ]] || die "the static IP reads back on '${SIP_TO:-nothing}', not ${NEW}"
fi
IP_MOVED=1
echo "    ${STATIC_IP_NAME} (${SIP_ADDR}) is on ${NEW}"

# ── Step 7: the real database, before the origin port opens ─────────────────

echo "== Step 7: the real database onto ${NEW}, before port ${ORIGIN_PORT} opens"
if (( ADOPTED )); then
  if [[ -n "$REC_DB" ]]; then
    echo "    restored earlier: ${REC_DB}"
  else
    cr_warn "Terraform already manages ${NEW} and this restore records no database restore onto it. It is not repeated over a site that may be serving; check the database on ${NEW} by hand."
  fi
else
  poll "Lightsail to report the host keys of ${NEW}" build_api_pin
  if ! poll_until on_api_pin host_answers_quietly; then
    on_api_pin require_host_is "$ALIAS" "$TARGET" || true
    die "the restored host behind ${ALIAS} did not confirm it is ${TARGET}. Port ${ORIGIN_PORT} stays closed; run again once it answers"
  fi
  echo "    host confirmed: ${ALIAS} is ${TARGET}, reached on the keys Lightsail reports for ${NEW}"
  if [[ -z "$REC_DB" ]]; then
    [[ -n "$REC_BACKUP" ]] || die "no last backup of ${OLD} is recorded, so the real database cannot be put back and ${NEW} stays off the public path (port ${ORIGIN_PORT} closed). Choose the backup to restore and run again with --db-snapshot <key>"
    on_api_pin host_hold \
      || die "the service or the backup timer on ${NEW} did not stop (${HOST_STEP_WHY}), so the snapshot's database may still be serving or uploading. Nothing was restored and port ${ORIGIN_PORT} stays closed"
    echo "    footbag.service and footbag-backup.timer stopped on ${NEW}"
    echo "== Restoring ${REC_BACKUP} onto ${NEW} through scripts/restore-db.sh (it asks for its own APPLY)"
    # A live recovery carries its flag to the database restore, which applies
    # the same refusal to a live production.
    live_flag=()
    (( LIVE_RECOVERY )) && live_flag=(--live-recovery)
    FOOTBAG_KNOWN_HOSTS="$API_PIN" hand_on "$RESTORE_DB" --target "$TARGET" --snapshot "$REC_BACKUP" "${live_flag[@]+"${live_flag[@]}"}" \
      || die "the database restore onto ${NEW} did not complete; its own output above says why. ${NEW} stays off the public path (port ${ORIGIN_PORT} closed) with its backups stopped. Run again to retry"
    aws_ls tag-resource --resource-name "$REC_NAME" --tags "key=${TAG_DB},value=${REC_BACKUP}" >/dev/null \
      || die "the database is restored but ${REC_NAME} could not record it; a re-run restores ${REC_BACKUP} again"
    REC_DB="$REC_BACKUP"
  else
    echo "    restored earlier: ${REC_DB}"
  fi
  on_api_pin host_release \
    || die "the backup timer on ${NEW} did not start again (${HOST_STEP_WHY}), so backups are stopped. Run again to retry"
  echo "    footbag-backup.timer started again on ${NEW}"
fi

# ── Step 8: adoption into Terraform ──────────────────────────────────────────

echo "== Step 8: adopt ${NEW} into Terraform"
tf_now="$(tf_output lightsail_instance_name)"
if [[ "$tf_now" == "$NEW" ]]; then
  echo "    Terraform already names ${NEW}"
else
  # The values file, written through its link so the link into the private
  # checkout survives, with the change shown first.
  [[ -e "$VALUES_FILE" ]] || die "${VALUES_FILE} does not exist; the private operations checkout must be linked"
  values_tmp="$(tmp_file values)"
  { grep -v -E '^[[:space:]]*lightsail_instance_name[[:space:]]*=' "$VALUES_FILE" || [[ $? == 1 ]]
    printf 'lightsail_instance_name = "%s"\n' "$NEW"; } > "$values_tmp"
  if cmp -s "$values_tmp" "$VALUES_FILE"; then
    echo "    ${VALUES_FILE} already names ${NEW}"
  else
    echo "    values file change:"
    # diff exits 1 when the files differ, which is the case here.
    diff -u "$VALUES_FILE" "$values_tmp" | sed 's/^/      /' || [[ $? == 1 ]]
    tfvars_replace "$VALUES_FILE" < "$values_tmp"
    echo "    wrote lightsail_instance_name to ${VALUES_FILE}"
  fi

  state_list="$(tf state list 2>/dev/null)" || die "could not list ${TF_DIR} state"
  if grep -qxF "$TF_INSTANCE" <<< "$state_list"; then
    # Before the old instance leaves state, the tree must already be taking the
    # name from the values file, which shows as a plan to replace the instance
    # with one of the new name. Without that, removing it from state would only
    # make the next plan create an empty instance under the old name.
    pre="$(plan_json)"
    printf '%s' "$pre" | jq -e --arg inst "$TF_INSTANCE" --arg new "$NEW" \
        'any(.resource_changes[]?; .address == $inst and ((.change.actions | index("delete")) != null) and .change.after.name == $new)' >/dev/null \
      || die "${TF_DIR} does not take the instance name from lightsail_instance_name, so the restored host cannot be adopted. Nothing was removed from state. The Terraform change that reads the name from the values file and imports it is needed first."
    check_pre_plan "$pre" || die "stopped with ${TF_INSTANCE} still in state. Resolve that change in ${TF_DIR} and run again."
    check_new_matches "$pre" || die "stopped with ${TF_INSTANCE} still in state."
    forget=("$TF_INSTANCE")
    grep -qxF "$TF_PORTS" <<< "$state_list" && forget+=("$TF_PORTS")
    echo "    removing ${forget[*]} from state (the old instance is not destroyed)"
    tf state rm "${forget[@]}" >/dev/null || die "terraform state rm was refused; state is as it was"
  else
    echo "    ${TF_INSTANCE} is already out of state"
  fi

  json="$(plan_json)"
  check_adoption_plan "$json" || die "stopped before applying. Run again once the plan shows only the adoption."
  echo "    the plan imports ${NEW}, creates its firewall, publishes its name, and changes nothing else"
  echo "== Applying through scripts/terraform-apply.sh"
  bash "$TF_APPLY" --target "$TARGET" </dev/null || die "the Terraform apply did not complete; run again to resume"
  tf_now="$(tf_output lightsail_instance_name)"
  [[ "$tf_now" == "$NEW" ]] || die "after the apply Terraform still names ${tf_now}, not ${NEW}"
fi
# This workstation's values file must name the restored instance too, or its
# plan replaces it. A restore run elsewhere wrote that line on its own
# workstation, and the commit carrying it is in the private operations checkout.
[[ -e "$VALUES_FILE" ]] || die "${VALUES_FILE} does not exist; the private operations checkout must be linked"
grep -qxE "[[:space:]]*lightsail_instance_name[[:space:]]*=[[:space:]]*\"${NEW}\"[[:space:]]*" "$VALUES_FILE" \
  || die "Terraform names ${NEW}, but ${VALUES_FILE} on this workstation does not record lightsail_instance_name = \"${NEW}\", so a plan here would replace the restored host. Pull the private operations checkout, which carries the restore's values-file commit, and run again."
# Proved, not assumed: a plan now leaves the instance, its firewall and the
# static IP's attachment exactly as they are.
after="$(plan_json)"
printf '%s' "$after" | jq -e --arg inst "$TF_INSTANCE" --arg ports "$TF_PORTS" --arg attach "$TF_ATTACH" '
    all(.resource_changes[]? | select(.address == $inst or .address == $ports or .address == $attach);
        .change.actions == ["no-op"] or .change.actions == ["read"])' >/dev/null \
  || die "a plan still proposes a change to the instance, its firewall or the static IP attachment"
echo "    a plan shows no change to ${NEW}, its firewall or the static IP"
# The apply restored the declared firewall, so the origin port is open now, to
# CloudFront's ranges and not to every address.
final_ports="$(port_states "$NEW")" || die "could not read the firewall of ${NEW}"
printf '%s' "$final_ports" | jq -e --argjson p "$ORIGIN_PORT" \
    'any(.[]; .fromPort <= $p and .toPort >= $p and ((.cidrs | length) > 0))' >/dev/null \
  || die "port ${ORIGIN_PORT} is not open on ${NEW} after the adoption apply, so CloudFront cannot reach the site"
printf '%s' "$final_ports" | jq -e --argjson p "$ORIGIN_PORT" \
    'all(.[] | select(.fromPort <= $p and .toPort >= $p); (.cidrs | index("0.0.0.0/0")) == null and (.ipv6Cidrs | index("::/0")) == null)' >/dev/null \
  || die "port ${ORIGIN_PORT} on ${NEW} admits every address, not only CloudFront's"
echo "    port ${ORIGIN_PORT} is open on ${NEW} to the declared ranges"

# ── Step 9: the host-key pin ─────────────────────────────────────────────────

echo "== Step 9: host-key pin for ${NEW}"
# The keys are the ones this run already read for NEW, so this step mints only
# when no earlier step did. The installer writes each line with the
# environment's tag after the key, which a match must allow for.
pin_current() {
  local pin="${FOOTBAG_KNOWN_HOSTS:-$FOOTBAG_KNOWN_HOSTS_DEFAULT}" alg pub n=0 host
  [[ -f "$pin" ]] || return 1
  host_key_rows "$NEW" || die "could not read the host keys of ${NEW}"
  while IFS=$'\t' read -r alg pub; do
    [[ -n "$alg" && -n "$pub" ]] || continue
    for host in "$SIP_ADDR" "[${SIP_ADDR}]:2222"; do
      grep -qxF -e "${host} ${alg} ${pub}" -e "${host} ${alg} ${pub} footbag-${TARGET}" -- "$pin" || return 1
    done
    n=$(( n + 1 ))
  done <<< "$HOST_KEY_ROWS"
  (( n > 0 ))
}
# The installer runs every time, even when the pin already carries these keys,
# as it does after a snapshot restore that kept the host keys: its instance
# record still names the old instance, and only the installer rewrites it. On a
# pin already current for the new instance it mints nothing.
bash "$PIN_INSTALLER" --target "$TARGET" </dev/null || die "scripts/install-known-hosts.sh did not complete"
pin_current || die "the pin does not carry ${NEW}'s host keys after the install. The installer reads the keys of the instance it is told is ${TARGET}'s host; it must read the name Terraform now holds, ${NEW}."
echo "    pinned and proved against ${NEW}'s keys"

# ── Step 10: the host and the site ───────────────────────────────────────────

# A host restored from a snapshot comes back with the snapshot's host state,
# sshd's configuration included, so a snapshot taken before the hardening
# restores the weaker posture with nothing to say so. Each child takes the sudo
# password on stdin, line 1, by a pipe; harden-sshd's production APPLY reads
# the terminal itself, so both run directly rather than under cr_run. A failure
# is listed as an error naming the command that fixes it, and the run goes on
# to prove what it still can, so the closing report states all of it.
HOST_STATE_FAILED=0
FIX_HARDEN="${RUN_REDIRECT}bash scripts/harden-sshd.sh --target ${TARGET} --apply"
harden_restored_sshd() {
  echo "== Proving sshd on ${NEW} is hardened"
  # The first read only decides whether the settings need applying, so its
  # output is not shown: a host already hardened needs no APPLY, and one that
  # is not is judged by the read after the apply, whose output is shown.
  local probe_out
  if probe_out="$(hand_on "$HARDEN_SSHD" --target "$TARGET" --expect-hardened 2>&1)"; then
    echo "    already hardened; nothing applied"
  else
    echo "    not proved hardened; applying the hardened settings through scripts/harden-sshd.sh --apply"
    if ! hand_on "$HARDEN_SSHD" --target "$TARGET" --apply; then
      cr_error "scripts/harden-sshd.sh --target ${TARGET} --apply did not complete on ${NEW}, so it keeps the sshd settings its snapshot carried; its output above says why. Fix with: ${FIX_HARDEN}"
      HOST_STATE_FAILED=1
      return 0
    fi
    if ! hand_on "$HARDEN_SSHD" --target "$TARGET" --expect-hardened; then
      cr_error "sshd on ${NEW} is not proved hardened after the apply (scripts/harden-sshd.sh --target ${TARGET} --expect-hardened failed; its output above says why). Fix with: ${FIX_HARDEN}"
      HOST_STATE_FAILED=1
      return 0
    fi
  fi
  cr_proved "sshd on ${NEW} is hardened, as scripts/harden-sshd.sh --expect-hardened judges it, with no self-revert pending"
}

bootstrap_status_restored() {
  echo "== Reading every bootstrap step on ${NEW} through scripts/bootstrap-host.sh --status"
  if hand_on "$BOOTSTRAP_HOST" --target "$TARGET" --status; then
    cr_proved "every bootstrap step reads done on ${NEW}, as scripts/bootstrap-host.sh --status reports"
  else
    cr_error "scripts/bootstrap-host.sh --target ${TARGET} --status reports a step pending or unread on ${NEW}; each row above names its command. Finish them with: ${RUN_REDIRECT}bash scripts/bootstrap-host.sh --target ${TARGET}"
    HOST_STATE_FAILED=1
  fi
}

verify_restored_host
harden_restored_sshd
# The restore is complete here; the lineage proof below waits on the backup
# timer, so the elapsed time is taken before it.
ELAPSED="$(elapsed_line "$STARTED")"

# ── Step 11: the snapshot's database never reached the bucket ──────────────

prove_lineage
bootstrap_status_restored

# ── Step 12: the report ──────────────────────────────────────────────────────

instance_is "$OLD" stopped || die "${OLD} is not stopped; a restore leaves it stopped until --delete-old"
echo ""
if (( HOST_STATE_FAILED )); then
  echo "== ${TARGET} restored onto ${NEW}, but its host state is not proved: the errors below name the fix =="
elif [[ -n "$REC_DB" ]]; then
  echo "== ${TARGET} restored: ${NEW} answers as ${TARGET} and is ready, on the database"
  echo "   ${REC_DB}; ${OLD} is stopped =="
else
  echo "== ${TARGET} restored: ${NEW} answers as ${TARGET} and is ready; ${OLD} is stopped =="
fi
if [[ -n "$REC_DB" ]]; then
  cr_proved "the database ${REC_DB} was restored onto ${NEW} through scripts/restore-db.sh before port ${ORIGIN_PORT} opened"
else
  cr_unproved "which database ${NEW} serves: this restore records no database restored onto it"
fi
cr_proved "${NEW} holds ${STATIC_IP_NAME}, is the instance Terraform manages, and a plan changes nothing about it"
cr_proved "port ${ORIGIN_PORT} on ${NEW} is open to the declared ranges and not to every address"
cr_proved "the host-key pin carries ${NEW}'s keys as Lightsail reports them"
cr_proved "the host behind ${ALIAS} records FOOTBAG_ENV=${TARGET} and the site answered ready"
cr_proved "${OLD} is stopped, not deleted"
echo "   ${ELAPSED}"
echo ""
echo "Next, in order:"
echo "  1. Commit the values-file change in the private operations checkout."
echo "  2. Once the drill has passed, delete the old instance in its own approved step:"
echo "       ${RUN_REDIRECT}bash scripts/restore-host.sh --target ${TARGET} --delete-old"
echo "  3. If the host sudo password was rotated after the snapshot was taken, the"
echo "     restored host is back on the older one. Run the rotation again:"
echo "       bash scripts/rotate-host-password.sh --target ${TARGET}"
cr_finish
