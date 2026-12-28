#!/usr/bin/env bash
# production-readiness-sitting.sh -- run one pass of the production-readiness
# sitting for one environment: every step's own script in order, every check
# only a person can make asked at the terminal, and a row in the cutover log for
# each step as it ends. Pass 1 needs no DNS and runs on staging and production;
# pass 2 (after the nameserver move, the go-live window rehearsed), pass 3 (the
# final pass on the frozen commit) and the cutover itself are production's
# alone. The cutover is pass 4 (the final load, to the go decision, with the
# legacy site still up), pass 5 (the go and the notice window, up to the
# opening) and pass 6 (the opening and the 48-hour close): three passes, so no
# one command carries on into the notice or the opening. Pass 5 also fills in
# the cutover log's mail and alarm results, which the opening refuses without.
# A pass 5 stop between the mail apply and a yes to the mail results offers the
# hold: outbound mail paused and the mail apply reverted, the results marked
# pending again; the next run's mail apply then resumes outbound mail.
#
# WHY THIS EXISTS.
#
# Each pass is many steps across dozens of scripts, with human checks between
# them (did the alarm mail arrive, is a member signed in). Run by hand from a
# list, a step is skipped or run out of order under pressure, a check is
# remembered rather than asked, and the record is written afterwards from memory.
# Here the order, the questions and the record are the script's: it stops at the
# first step that does not finish, names every step that did not run, and prints
# the one command that resumes from where it stopped. Every row names the commit
# it ran at, how many of the paths its step runs differed from it, and a
# fingerprint of those differences, so a row can be matched to the code that
# wrote it.
#
# HOW A STEP RUNS. Each step's script runs as a child, at this terminal, with its
# closing report collected privately so the step's outcome is read from it and
# its warnings carried into this run's report. Every step is one of:
#   read     a check; run every time, and its exit decides it. One that must
#            wait on an earlier step (after=) waits at the terminal when the
#            time is within the hour; further off, it is recorded as deferred
#            and the run carries on and ends pending.
#   read+act a read that follows something only a person can do (a sign-in,
#            a checkout, a Dashboard change): the act is shown and the run
#            waits for Enter, then the read decides the step. No question is
#            asked: what the act should have done is read, not attested.
#   idem     an apply whose re-run is its own proof; run every time. One whose
#            proof is "defer=<codes>" may end on an exit in <codes>, which
#            says its outcome cannot be proved yet (a gate whose alarm's
#            metric is not arriving): it is recorded as deferred, and the run
#            carries on and ends pending.
#   once     an act that is not repeated; a log row never skips it.
#   ask      a yes/no question at the terminal; only "yes" passes. One whose
#            proof is a read is not asked when that read already passes.
#   record   a check made from the cutover log alone, running and asking
#            nothing: proof "since=<id>" and, in place of a command,
#            "<pass>:<id> <id> ...". It passes only when every listed step of
#            that pass reads ok and all of them started after <id> finished.
#   digest   the preserved tables' digests, saved before a migration and
#            compared after it.
#   blocked  work not yet scriptable; it is recorded and passed over, and the
#            run ends pending (exit 3), so the pass cannot read as done. A step
#            that stands on it (named beside the list, as "<step>:<needed>")
#            is recorded as skipped and not run; every other step still runs.
#   mailwalk the alarm-mail confirmation walk, at the terminal. Every
#            subscription confirmed is ok; a topic the operator leaves pending
#            (its exit 3) is recorded as deferred and the run carries on, since
#            alarm mail must not block the pass, and ends pending; any other
#            failure stops it.
# A kind ending in "+mail" needs a confirmed alarm-mail subscription (a test
# alarm, a drill or proof that asks whether its email arrived). Each target's
# mailwalk step comes before its first such step; until the environment's
# subscription status reads clean, such a step is recorded as deferred and the
# run carries on, and the closing report lists it as not proven.
# A kind carrying "+heavy" (a host rebuild, a restore, a fresh instance's
# bootstrap) runs only after scripts/check-env-health.sh finds no critical
# alarm firing, printing the host's CPU burst capacity, and is followed by the
# same read, which waits for the step's own expected alarms to clear; either
# failing stops the run.
# A heavy step also carrying "+fresh" (the bootstrap of a fresh instance, which
# restores its database) gives the read before it --fresh-instance: the instance
# has no database for its backups to read, so the backup alarms stay in ALARM
# until this step ends them. The read after it waits 25 minutes rather than 10,
# long enough for the first backups to run and those alarms, which judge
# ten-minute periods, to return to OK.
#
# GROUPS (staging only). The staging list is split into two groups, each run
# as one command: "proofs", every step that takes no downtime, and "drills",
# every step that stops, replaces or restores the host. So the proofs sitting and the drills sitting are each one
# command, and staging's downtime stays inside the drills sitting. Every
# staging step is in exactly one group. A group runs its steps in list order;
# with --changed it runs only those not yet recorded ok or whose recorded row
# has lapsed, which on staging includes a row whose code has changed since.
#
# THE CREDENTIAL. The host sudo password arrives once. Staging's comes on
# stdin, from the file the environment's alias selects; production's is never
# filed, so the run asks for it once at the terminal. It goes on stdin to
# exactly the steps that take it, never in argv, production's marked as handed
# on so the step does not ask again; every other step reads the terminal on
# stdin. A production step that acts on staging gets staging's password the
# same way, read from the file staging's alias selects when that step runs. The
# production deploy reads its own password at the terminal, by its own design.
#
# WHAT IT REFUSES.
#   - A run with no --target, or any target but staging or production.
#   - A real staging run with a terminal on stdin (the credential file is
#     named), or any run with no terminal to ask on.
#   - Any AWS identity but the footbag-operator IAM user.
#   - A cutover log that is missing. Each row goes at the end of this pass's
#     own section, so a section added after it is left where it is.
#   - A tree with no commit to name in its rows (not a git checkout).
#   - A --from-step or --to-step naming no step of the pass's list.
#   - A pass whose needs list holds a pair not naming two of its own steps.
#   - A staging group list naming a step the list lacks, one step in two
#     groups, or a staging step in none.
#   - --group on production, a group name the list does not have, or --group
#     with --from-step or --to-step (a group need not be one stretch).
#   - --changed without --group, or with --dry-run (it reads the log).
#   - Any pass but 1 on staging, or a pass that is not 1 to 6.
#
# Usage:
#   < ~/AWS/AWS_OPERATOR.txt bash scripts/production-readiness-sitting.sh \
#     --target staging [--from-step <id>] [--to-step <id>]
#   < ~/AWS/AWS_OPERATOR.txt bash scripts/production-readiness-sitting.sh \
#     --target staging --group <proofs|drills> [--changed]
#   bash scripts/production-readiness-sitting.sh --target production
#   bash scripts/production-readiness-sitting.sh --target production --pass 2
#   bash scripts/production-readiness-sitting.sh --target <env> --dry-run
#   < ~/AWS/AWS_OPERATOR.txt bash scripts/production-readiness-sitting.sh \
#     --target staging --status
#   bash scripts/production-readiness-sitting.sh --target production --status
#   bash scripts/production-readiness-sitting.sh --target production --pass 3 \
#     --lapsed-since <tag>
#
# A production run, and a production --status, asks for the host sudo password
# once at the terminal. --lapsed-since asks nothing and needs no credential.
#
# Flags:
#   --target <staging|production>  Required, no default.
#   --pass <1-6>  Which pass to run; 1 when not given. 2 to 6 are
#               production's, each recorded in its own cutover log section.
#   --from-step <id>, --to-step <id>  Run only that stretch of the list.
#   --group <proofs|drills>  (staging) Run only that group's steps, in order.
#               A stop's resume line repeats it, with --changed.
#   --changed   (with --group) Only the group's steps with no ok row, or whose
#               ok row has lapsed or (staging) whose code has changed since;
#               a step that runs no traced code (a question, an npm leg) only
#               when it has no ok row. A step that resumes at an earlier one
#               brings that stretch with it.
#   --dry-run   List the steps and their commands. Reads nothing, runs nothing,
#               writes nothing, and needs no credential.
#   --status    Run only the proof commands, read the rest from the log, and
#               write nothing. Without a credential (on staging, none on
#               stdin; on production, an empty answer when it asks once at
#               the terminal) the proofs that need one read UNKNOWN. A read proved by its own output
#               (stdout=) is read from the log here, as it is not re-run. A
#               row recorded ok reads LAPSED, and pending, when it names no
#               commit or the code it ran has changed since. The staging pass
#               is not run again, so on staging a row whose code has changed
#               since, or that ran beside uncommitted changes since gone,
#               still stands, saying so; one naming no commit, or a commit
#               this checkout lacks, still reads LAPSED. A heavy
#               step refused for the host's health does not hide an earlier
#               ok row for it.
#   --lapsed-since <rev>  (production) Whether the pass's record still proves
#               the tree, read from the log alone: it runs nothing, writes
#               nothing and asks nothing. A change made after certification
#               needs re-running exactly the steps it made stale, so every step
#               of the pass must have a last row reading ok that has not
#               lapsed. And every path changed since <rev>, untracked files
#               included, must be an input some step of the pass traces, an
#               input of the full-data load (whose own data-quality checks
#               prove what it reads), or a file nothing deployed reads (docs/,
#               the top-level *.md files, LICENSE). A path none of these
#               accounts for, a change no recorded step could have proved, fails
#               it: the check fails closed.
#
# Exit: 0 every step done; 1 a step failed or was declined, any error, or a
# refusal, or (--lapsed-since) a step not proved or a path not accounted for;
# 2 usage error; 3 nothing failed but a step was blocked, skipped or deferred,
# or (--status) anything is pending.
#
# Test seams (CI only), each announced on stderr:
#   SITTING_ROOT       the tree holding the child scripts and the cutover log
#   SITTING_NPM_BIN    replaces npm
#   SITTING_AWS_BIN    replaces the aws CLI for the snapshot listing
#   SITTING_POLL_SECS  replaces the minute between not-before checks
set -euo pipefail

TARGET=""
PASS=1
FROM_STEP=""
TO_STEP=""
MODE=run
GROUP=""
CHANGED=0
SINCE_REV=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; } ;;
    --group) GROUP="${2:-}"; shift 2 || { echo "ERROR: --group requires an argument" >&2; exit 2; } ;;
    --changed) CHANGED=1; shift ;;
    --pass) PASS="${2:-}"; shift 2 || { echo "ERROR: --pass requires an argument" >&2; exit 2; } ;;
    --from-step) FROM_STEP="${2:-}"; shift 2 || { echo "ERROR: --from-step requires an argument" >&2; exit 2; } ;;
    --to-step) TO_STEP="${2:-}"; shift 2 || { echo "ERROR: --to-step requires an argument" >&2; exit 2; } ;;
    --dry-run) MODE=dry; shift ;;
    --status) MODE=status; shift ;;
    --lapsed-since) MODE=lapsed; SINCE_REV="${2:-}"; shift 2 || { echo "ERROR: --lapsed-since requires a revision" >&2; exit 2; } ;;
    -h|--help) sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "ERROR: unknown argument '$1'" >&2; exit 2 ;;
  esac
done

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/host-env-remote.sh
source "${REPO_ROOT}/scripts/lib/host-env-remote.sh"
# A sitting is started by a person, never by another run, so production's
# password is typed here: a handoff marker it was started with is dropped.
operator_password_handoff_refuse
require_target "$TARGET" staging production || exit 2
case "$PASS" in
  1) ;;
  2|3|4|5|6) [[ "$TARGET" == production ]] || { echo "ERROR: pass ${PASS} is production's alone: staging has no custom domain, preview or go-live window to rehearse." >&2; exit 2; } ;;
  *) echo "ERROR: --pass takes 1 to 6 (got '${PASS}')" >&2; exit 2 ;;
esac
if [[ -n "$GROUP" ]]; then
  [[ "$TARGET" == staging ]] || { echo "ERROR: --group is staging's alone: each production pass runs as one list, in order." >&2; exit 2; }
  if [[ -n "$FROM_STEP" || -n "$TO_STEP" ]]; then
    echo "ERROR: --group runs a whole group, which need not be one stretch of the list, so it does not combine with --from-step or --to-step; resume a group with --group ${GROUP} --changed." >&2
    exit 2
  fi
fi
(( ! CHANGED )) || [[ -n "$GROUP" ]] || { echo "ERROR: --changed narrows a group to the steps not yet done or whose code has changed, so it needs --group." >&2; exit 2; }
if [[ "$MODE" == lapsed ]]; then
  [[ "$TARGET" == production ]] || { echo "ERROR: --lapsed-since asks whether a production pass still proves the tree; the staging pass is not run again." >&2; exit 2; }
  [[ -n "$SINCE_REV" ]] || { echo "ERROR: --lapsed-since requires a revision" >&2; exit 2; }
  [[ -z "$FROM_STEP$TO_STEP" ]] || { echo "ERROR: --lapsed-since judges the whole pass, so it does not combine with --from-step or --to-step." >&2; exit 2; }
fi
if (( CHANGED )) && [[ "$MODE" == dry ]]; then
  echo "ERROR: --changed reads the cutover log to choose its steps, and a dry run reads nothing; --status --group ${GROUP} --changed lists them." >&2
  exit 2
fi

ROOT="${SITTING_ROOT:-$REPO_ROOT}"
NPM_BIN="${SITTING_NPM_BIN:-npm}"
AWS_BIN="${SITTING_AWS_BIN:-aws}"
POLL_SECS="${SITTING_POLL_SECS:-60}"
for seam in SITTING_ROOT SITTING_NPM_BIN SITTING_AWS_BIN SITTING_POLL_SECS; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
done
LOG="${ROOT}/footbag_private_repo/cutover/CUTOVER_LOG.md"
# Each pass writes its own section, so a later pass's re-run of a step is read
# apart from the earlier pass's row for it.
section_of() {
  case "$1" in
    1) printf '%s' '## 9. Production-readiness sitting' ;;
    2) printf '%s' '## 10. Production-readiness sitting, pass 2' ;;
    3) printf '%s' '## 11. Production-readiness sitting, pass 3' ;;
    4) printf '%s' '## 12. Production-readiness sitting, pass 4' ;;
    5) printf '%s' '## 13. Production-readiness sitting, pass 5' ;;
    6) printf '%s' '## 14. Production-readiness sitting, pass 6' ;;
  esac
}
SECTION="$(section_of "$PASS")"

# ── The steps ────────────────────────────────────────────────────────────────
# id | kind | stdin | proof | command, question or reason | fallback | act
#
# stdin: cred (the password on line 1), scred (staging's password on line 1, in
# a production run) or tty. proof:
#   -                       nothing beyond the step's own exit
#   log                     the log row is the record
#   rerun                   the idempotent re-run is the proof
#   <stdin>:<codes>=<cmd>   a read, run after the step, whose exit is one of
#                           <codes> confirms it
#   fact=<name>             the step's report must carry this fact
#   stdout=<ERE>[ && <ERE>...]  every pattern must match a line of the step's
#                           output; no pattern may hold "|" or a quote
#   defer=<codes>           (idem) the re-run is the proof, as rerun; an exit
#                           in <codes> is recorded as deferred, not failed
#   save, match             (digest) save the digests, or compare with the saved
#   after=<id>+<minutes>    (read) not before <id> finished plus the minutes.
#   after=<id>@HH:MM+<minutes>   (read) not before the next HH:MM UTC after <id>
#                           finished, plus the minutes.
#   after=<id>^hour+<minutes>    (read) not before the top of the clock hour
#                           <id> finished in, plus the minutes.
#                           Each of the three, when more than an hour off, is
#                           recorded as deferred. It
#                           may lead another proof as "after=... && <proof>",
#                           so a read waits and is then judged by that proof
#   exit=<codes>            (read) the step's own exits that count as done
# Placeholders, each checked against a strict pattern before use:
#   {SNAPSHOT}                 the newest routine backup key
#   {SINCE<id>}                the UTC time step <id> started
#   {RUNS_FILE<id>}            a file of the runs since step <id> started, one
#                              per line: "<start> <finish> <step>"
#   {ROUTE53_NS}               the first of production's Route 53 nameservers
#   {MIGRATION}                a probe migration made fresh for this run
#   {PROBE_CLEANUP<id>}        a migration removing step <id>'s probe table
#   {EVIDENCE_DIR}             a new folder for exported evidence:
#                              readiness-evidence/<target>-<UTC time> in the
#                              private checkout, gitignored there, not yet made
# fallback: offered, when the step fails, as one more command to finish it.
# act: (read+act only) the instruction shown before the read, as a seventh field.

STAGING_STEPS=(
  's01c|idem|tty|rerun|scripts/terraform-apply-all.sh --target staging'
  's01b|idem|tty|rerun|scripts/apply-account-baseline.sh --enable-guardduty'
  # The code the applied trees stand on deployed, then the burst alarm's gate
  # turned on. The gate refuses (exit 3) while the metric its alarm reads is
  # not arriving yet; that is recorded as deferred, not failed.
  's01d|once|tty|log|deploy_to_aws.sh --target staging'
  's01e|idem|tty|defer=3|scripts/set-terraform-gate.sh --target staging --gate enable_burst_alarm --state on'
  's02|idem|cred|cred:0=scripts/bootstrap-host.sh --target staging --status|scripts/bootstrap-host.sh --target staging'
  # The host and workstation reads production runs at p02a, p05a, p05d, p06a,
  # p07g and p04b, each proved on staging first. The release step is applied
  # here, as at p02c: its re-run succeeds only on a host at the pinned
  # release with nothing left to install.
  's02a|read|tty|-|scripts/check-versions.sh'
  's02b|idem|cred|rerun|scripts/step-amazon-linux.sh --target staging'
  's02c|read|cred|-|scripts/harden-sshd.sh --target staging --expect-hardened'
  's02d|read|cred|-|scripts/verify-host-env.sh --target staging'
  's02e|read|tty|-|scripts/verify-replication.sh --target staging'
  # Every object older than its replication rule, which carries no status a
  # per-object read could judge, is read by comparing the two key sets.
  's02e1|read|tty|-|scripts/verify-replication.sh --target staging --inventory'
  # The weekly restore test of the newest cross-region backup, installed beside
  # the backup timer and run once there. Its alarm's gate refuses (exit 3)
  # until the test's age metric is arriving; that is recorded as deferred.
  's02g|idem|cred|rerun|scripts/install-backup-timer.sh --target staging'
  's02h|idem|tty|defer=3|scripts/set-terraform-gate.sh --target staging --gate enable_restore_test_alarm --state on'
  # Staging's backups and media, which hold member data once staging carries a
  # copy of production, read by no dev-and-tester; production reads it at p07o.
  's02i|read|tty|stdout=^No findings\.$|scripts/verify-dev-tester-role-denials.sh --profile footbag-operator'
  's02f|read|tty|-|npm run test:deployed -- --target staging'
  's03|mailwalk|tty|log|scripts/confirm-alarm-subscription.sh --target staging'
  's04a|once+mail|tty|log|scripts/send-test-alarm.sh --target staging --region us-west-2 --alarm footbag-staging-media-replication-backlog'
  's04b|read+mail|tty|-|scripts/verify-alarm-mail.sh --target staging --since {SINCE<s04a} --cycle footbag-staging-media-replication-backlog@us-west-2'
  's04c|read+mail|tty|-|scripts/send-test-alarm.sh --target staging --region us-west-2 --status --expect OK --wait-minutes 10 --alarm footbag-staging-media-replication-backlog'
  's04d|read+mail|tty|-|scripts/host-diagnostics.sh --target staging active-alarms'
  # A real outage line through the log group and the metric filter to the
  # alarm, so the alarm is proved watching its metric, not only set by hand.
  's04e|once+mail|tty|log|scripts/verify-captcha-outage-alarm.sh --target staging'
  's05b|digest|tty|save|scripts/host-diagnostics.sh --target staging table-digests'
  's05c|once|cred|fact=migration-applied|scripts/deploy-migrate.sh --target staging --migration {MIGRATION}'
  's05e|digest|tty|match|scripts/host-diagnostics.sh --target staging table-digests'
  's06|once|cred|log|scripts/restore-db.sh --target staging --snapshot {SNAPSHOT}|scripts/restore-db.sh --target staging --resume-erasure-replay'
  's07d|once|cred|log|scripts/deploy-migrate.sh --target staging --migration {PROBE_CLEANUP<s05c}'
  's08a|read|tty|stdout=^SSM  \(/footbag/staging/app/payments_armed\): [a-z]+$|scripts/arming.sh --target staging --status --profile footbag-operator'
  's08b|idem|tty|rerun|scripts/arming.sh --target staging --state dark --profile footbag-operator'
  's08c|read|tty|stdout=^tfvars .*: payments_armed = dark$ && ^SSM  \(/footbag/staging/app/payments_armed\): dark$|scripts/arming.sh --target staging --status --profile footbag-operator'
  's08d|idem|tty|rerun|scripts/arming.sh --target staging --state armed --profile footbag-operator'
  's08e|read|tty|stdout=^tfvars .*: payments_armed = armed$ && ^SSM  \(/footbag/staging/app/payments_armed\): armed$|scripts/arming.sh --target staging --status --profile footbag-operator'
  's09e|idem|tty|rerun|scripts/admin-bootstrap-token.sh --target staging cleanup'
  's09f|read|tty|stdout=^ABSENT:|scripts/admin-bootstrap-token.sh --target staging status'
  # A throwaway test account built on a past player's record, its data
  # downloaded, then deleted: each run uses one such record on staging up.
  's09g|once|tty|log|scripts/verify-data-rights.sh --target staging'
  # Production's one way back when every administrator is lost, so it is walked
  # here first, while an administrator is still in place to undo it.
  's09h|read+act|tty|stdout=^ABSENT:|scripts/admin-bootstrap-token.sh --target staging status||Administrator recovery rehearsal (gate PC8). With an administrator still in place on staging, walk every step of "Staging rehearsal of the recovery" in the private DEVOPS_GUIDE.md: name an ordinary member who has finished signing up, see the token refused for a different member and accepted for the one named, check the administrators list, the audit log and both notices, then take the role back. This step then reads that no token is left.'
  's10a|once+mail|cred|log|scripts/incident-drill.sh --target staging'
  # The host rebuild drills, timed by their log rows against the four-hour
  # objective: a restore from the automatic snapshot, then a fresh instance.
  's11a|read|tty|-|scripts/verify-host-snapshots.sh --target staging'
  's11b|read|cred|-|scripts/bootstrap-host.sh --target staging --status'
  's11c|once+heavy|cred|log|scripts/restore-host.sh --target staging'
  's11d|once|tty|log|deploy_to_aws.sh --target staging'
  's11e|read|cred|-|scripts/bootstrap-host.sh --target staging --status'
  's11g|read|cred|stdout=^  Members: +[1-9][0-9]*$ && ^  Newest audit: +[0-9]{4}-|scripts/restore-db.sh --target staging --drill'
  # The three account-wide alarms live in the production tree, so a staging
  # run raises them too: each change to ALARM since the restore began must fall
  # inside one of this pass's runs since then.
  's11h|read|tty|-|scripts/verify-alarm-mail.sh --target staging --since {SINCE<s11c} --windows-file {RUNS_FILE<s11c} --unexplained footbag-production-iam-write footbag-production-alerting-disabled footbag-production-break-glass-host-access'
  's11i|once|cred|log|scripts/restore-host.sh --target staging --delete-old'
  's11j|once|cred|log|scripts/bootstrap-host.sh --target staging --replace-instance'
  # The fresh instance comes back the way a live production's does: the
  # release installed unstarted, the newest backup restored with its erasure
  # replay, then the code deploy, all inside the bootstrap.
  's11k|idem+heavy+fresh|cred|cred:0=scripts/bootstrap-host.sh --target staging --status|scripts/bootstrap-host.sh --target staging --restore-database'
  # The fresh instance held no database for a time, so its stale-backup alarm
  # fired and cleared, and its email arrived.
  's11k1|read+mail|tty|-|scripts/verify-alarm-mail.sh --target staging --since {SINCE<s11j} --cycle footbag-staging-db-backup-stale'
  's11l|read|tty|-|scripts/verify-account-baseline.sh --profile footbag-operator'
  's11m|read|cred|stdout=^  Members: +[1-9][0-9]*$ && ^  Newest audit: +[0-9]{4}-|scripts/restore-db.sh --target staging --drill'
  's11n|read|tty|-|scripts/verify-alarm-mail.sh --target staging --since {SINCE<s11j} --windows-file {RUNS_FILE<s11j} --unexplained footbag-production-iam-write footbag-production-alerting-disabled footbag-production-break-glass-host-access'
  # The fresh instance proved to come back hardened, wired and serving.
  's11o|read|cred|-|scripts/harden-sshd.sh --target staging --expect-hardened'
  's11p|read|cred|-|scripts/verify-host-env.sh --target staging'
  's11q|read|tty|-|npm run test:deployed -- --target staging'
  # An earlier release deployed over the current one, and the current one back.
  's11w|once|tty|log|scripts/rehearse-code-rollback.sh --target staging'
  # The retention rules' outcome on the snapshots bucket, and a deleted
  # object brought back into each served bucket by both of its recoveries.
  's12|read|tty|-|scripts/apply-snapshot-retention.sh --target staging --verify --profile footbag-operator'
  's13a|once|tty|log|scripts/restore-bucket.sh --target staging --bucket media --drill'
  's13b|once|tty|log|scripts/restore-bucket.sh --target staging --bucket archive --drill'
  # The fresh instance's own automatic snapshot. The first one is taken in the
  # next daily window, which Lightsail opens at the hour Terraform sets and may
  # use any of the 45 minutes after, so it is read once that has passed.
  's13c|read|tty|after=s11j@14:00+45|scripts/verify-host-snapshots.sh --target staging --require-taken'
  's13d|read|tty|-|scripts/host-diagnostics.sh --target staging job-runs SYS_Cleanup_Expired_Tokens --within-hours 26'
  # The incident reads, each as an operator would first reach for it.
  's13e|read|tty|-|scripts/check-env-health.sh --target staging --incident'
  's13f|read|tty|-|scripts/host-diagnostics.sh --target staging clock'
  's13g|read|tty|-|scripts/host-diagnostics.sh --target staging disk'
  's13h|read|tty|-|scripts/host-diagnostics.sh --target staging journal footbag-backup.service'
  's13i|read|cred|-|scripts/reclaim-host-disk.sh --target staging'
  's13j|read|cred|-|scripts/resync-host-clock.sh --target staging'
  # The incident levers, each pulled and put back. A pause reads its switch
  # back itself, so its own exit is the proof; the gate's after-apply check
  # reads the site through CloudFront in both states.
  's13k|once|cred|log|scripts/payments-pause.sh --target staging --pause --reason readiness-drill'
  's13l|once|cred|log|scripts/payments-pause.sh --target staging --resume --reason readiness-drill-ended'
  's13m|once|cred|log|scripts/outbound-mail-pause.sh --target staging --pause --reason readiness-drill'
  's13n|once|cred|log|scripts/outbound-mail-pause.sh --target staging --resume --reason readiness-drill-ended'
  's13o|once|cred|log|scripts/bulk-send-pause.sh --target staging --pause --reason readiness-drill'
  's13p|once|cred|log|scripts/bulk-send-pause.sh --target staging --resume --reason readiness-drill-ended'
  's13q|idem|tty|rerun|scripts/set-terraform-gate.sh --target staging --gate enable_planned_maintenance --state on'
  's13r|idem|tty|rerun|scripts/set-terraform-gate.sh --target staging --gate enable_planned_maintenance --state off'
  's13s|once|cred|log|scripts/resync-host-clock.sh --target staging --apply'
  's13t|once|cred|log|scripts/reclaim-host-disk.sh --target staging --apply'
  # Adds one instance snapshot, which costs until it is deleted, and writes
  # the exported logs to a new folder in the operator's home, outside the
  # repository.
  's13u|once|tty|log|scripts/preserve-host-evidence.sh --target staging --out {EVIDENCE_DIR}'
  # Terraform's own record of staging, deleted and brought back from its
  # bucket's versions.
  's13v|once|tty|log|scripts/bootstrap-shared-state.sh --restore-state --tree staging --drill'
  # The archive as it stands once its bucket is the source of truth: staging
  # switched to it, filled from production's archive, and one page taken
  # through an edit and back.
  's14a|idem|tty|rerun|scripts/archive-source-switch.sh --target staging'
  's14b|once|tty|log|scripts/sync-archive-to-staging.sh'
  's14c|once|tty|log|scripts/rehearse-archive-edit.sh --target staging'
  's95|once+mail|cred|log|scripts/verify-prelive-probes.sh --target staging'
)

PRODUCTION_STEPS=(
  'p01a|read|tty|-|scripts/verify-production-release.sh'
  'p01b|read|tty|-|npm run test:smoke -- --target production captcha'
  'p02a|read|tty|-|scripts/check-versions.sh'
  'p02b|idem|cred|cred:0=scripts/bootstrap-host.sh --target production --status|scripts/bootstrap-host.sh --target production'
  'p02c|idem|cred|rerun|scripts/step-amazon-linux.sh --target production'
  'p03|idem|tty|rerun|scripts/terraform-apply-all.sh --target production'
  'p04a|once|tty|log|deploy_to_aws.sh --target production --all-data -W'
  # The browser check asks production's host for its address, which takes the
  # host password, so each of its rows is cred and is handed the one typed at
  # the start rather than asking again.
  'p04b|read|cred|-|npm run test:deployed -- --target production'
  # The origin answers through CloudFront and through nothing else.
  'p04c|read|cred|-|scripts/verify-origin-fence.sh --target production'
  'p05a|read|cred|-|scripts/step-amazon-linux.sh --target production --status'
  'p05b|read|cred|-|scripts/check-vulnerabilities.sh --target production'
  'p05c|once|cred|log|scripts/restart-host.sh --target production'
  'p05d|read|cred|-|scripts/harden-sshd.sh --target production --expect-hardened'
  # The firewall's SSH rules admit exactly what the values file declares.
  'p05d1|read|tty|-|scripts/authorize-operator-address.sh --target production --verify-firewall'
  'p06a|read|cred|-|scripts/verify-host-env.sh --target production'
  'p06b|read|tty|-|scripts/verify-cwagent-metrics.sh --target production --profile footbag-operator'
  'p06c|read|tty|-|scripts/verify-cwagent-metrics.sh --target production --profile footbag-operator --containers'
  'p06d|read|tty|-|scripts/verify-host-snapshots.sh --target production'
  'p07b|read|tty|stdout=^tfvars .*: payments_armed = dark$ && ^SSM  \(/footbag/production/app/payments_armed\): dark$|scripts/arming.sh --target production --status --profile footbag-operator'
  'p07c|read|tty|stdout=currently reads: false$|scripts/production-live-marker.sh --status --profile footbag-operator'
  'p07e|read|cred|stdout=^ 2\. Terraform +DONE  && ^ 3\. Payments +N-A +payments dark && ^ 4\. Backup pipeline +DONE  && ^ 8\. Deployed runtime +DONE |scripts/bringup-status.sh --target production --profile footbag-operator'
  'p07g|read|tty|-|scripts/verify-replication.sh --target production'
  'p07g1|read|tty|-|scripts/verify-replication.sh --target production --inventory'
  'p08c|read|cred|-|scripts/pre-cutover-checklist.sh --target production --no-snapshot --skip-tests --skip-outbox'
  # The application role may write the cutover's rollback artifact, and only
  # that, into the locked recovery bucket.
  'p08c1|read|tty|-|scripts/verify-preflip-write.sh --target production'
  'p07h|read|tty|-|scripts/apply-snapshot-retention.sh --target production --verify --profile footbag-operator'
  'p07i|read|tty|-|scripts/apply-bucket-tls-baseline.sh --verify-only --profile footbag-operator'
  'p07j|read|cred|stdout=^  enabled: enabled$ && ^  active:  active$ && ^  json: .namespace.: *.CWAgent/production.$|scripts/diagnose-cwagent.sh --target production'
  'p07k|read|tty|-|scripts/provision-ssm-secret.sh --target production --secret session_secret status --profile footbag-operator'
  'p07l|read|tty|-|scripts/verify-cutover-notice.sh --function --expect-live --profile footbag-operator'
  'p07m|read|cred|stdout=^live feed queues: .*/footbag-production-alarm-feed([[:space:]].*)?$ && ^live feed queues: .*/footbag-production-ses-feedback-feed([[:space:]].*)?$|scripts/activate-notification-feeds.sh --target production --status --profile footbag-operator'
  'p07n|read|cred|-|scripts/payments-pause.sh --target production --status'
  'p07o|read|tty|stdout=^No findings\.$|scripts/verify-dev-tester-role-denials.sh --profile footbag-operator'
  'p08d|once|cred|log|scripts/verify-prod-email.sh --profile footbag-production-runtime --read-profile footbag-operator --outbox'
  'p08e|once|cred|log|scripts/verify-prod-email.sh --profile footbag-production-runtime --read-profile footbag-operator --bounce-probe'
  'p08f|read|cred|after=p08e+5|scripts/host-diagnostics.sh --target production ses-bounces --since {SINCE<p08e}'
  # A staged bulk send at the outbox's cadence, then hard-bounce suppression
  # proved on a disposable member the proof creates and deletes.
  'p08h|once|tty|log|scripts/rehearse-bulk-send.sh --target production --scenario success --count 50 --raw-probe'
  'p08i|once|cred|log|scripts/verify-prod-email.sh --profile footbag-production-runtime --read-profile footbag-operator --suppression-proof'
  'p10a|read+act|cred|-|scripts/host-diagnostics.sh --target production onboarding --since {SINCE<p04a}||First admin. In a browser on the CloudFront distribution address, register the person who will be the first admin at /register as an ordinary member, verify their email, and finish the sign-up wizard, claiming their own past results in it: the claim page sends anyone mid-wizard back to it. This step then reads that a member registered since the rebuild at p04a is verified and through the wizard. Next, p10b mints a one-time admin claim token and prints it here; paste it at /admin/bootstrap-claim rather than typing it, since five wrong tries lock the claim for an hour. Never paste it, or the output it is printed in, into a chat or an email; if that happens, run the same script with cleanup, then p10b again.'
  'p10b|once|tty|log|scripts/admin-bootstrap-token.sh --target production --profile footbag-operator provision'
  'p10c|read|tty|stdout=^ABSENT:|scripts/admin-bootstrap-token.sh --target production --profile footbag-operator status --wait-minutes 30'
  'p10d|read|cred|stdout=6\. First admin +DONE|scripts/bringup-status.sh --target production --profile footbag-operator'
  # A freshly loaded database may hold no audit row, and these drills want one,
  # so each restores a backup taken after the first admin's claim wrote it.
  'p08a|read|cred|after=p10c+10 && stdout=^  Members: +[1-9][0-9]*$ && ^  Newest audit: +[0-9]{4}-|scripts/restore-db.sh --target production --drill'
  'p08b|read|cred|after=p10c+25 && stdout=^  Members: +[1-9][0-9]*$ && ^  Newest audit: +[0-9]{4}-|scripts/restore-db.sh --target production --drill --bucket footbag-production-db-snapshots-dr'
  'p10f|mailwalk|tty|log|scripts/confirm-alarm-subscription.sh --target production'
  # Every email subscription on production's alarm topics, main and critical
  # (and the us-west-2 one), read and recorded with its warnings before the
  # drills that raise them: 0 every one authenticated, 4 some confirmed by a
  # click, which still receives mail. While any is pending it is deferred, as
  # the drills are.
  'p13b|read+mail|tty|exit=0,4|scripts/reconfirm-alarm-subscriptions.sh --target production --status'
  'p13d|idem|tty|rerun|scripts/set-terraform-gate.sh --target production --gate enable_container_alarms --state on'
  'p13d1|idem|tty|rerun|scripts/set-terraform-gate.sh --target production --gate enable_burst_alarm --state on'
  # The weekly restore test, proved on staging at s02g and s02h: installed
  # beside the backup timer, which a host bootstrapped before it never gained.
  # Its alarm's gate, p13d3, waits until later in the list: armed at once, it
  # is deferred for want of the test's age metric, which takes up to a quarter
  # of an hour.
  'p13d2|idem|cred|rerun|scripts/install-backup-timer.sh --target production'
  'p13f3|read+mail|cred|-|scripts/host-diagnostics.sh --target production active-alarms'
  'p13g|idem|tty|rerun|scripts/set-terraform-gate.sh --target production --gate enable_host_key_alarm --state on'
  'p13h|idem|tty|rerun|scripts/set-terraform-gate.sh --target production --gate enable_jobs_heartbeat_alarm --state on'
  'p13i|read|tty|-|scripts/send-test-alarm.sh --target production --status --expect OK --wait-minutes 30 --alarm footbag-production-jobs-missed-run --alarm footbag-production-captcha-unavailable'
  'p13j|idem|tty|rerun|scripts/apply-account-baseline.sh --enable-guardduty'
  'p13k|once+mail|tty|log|scripts/prove-audit-alarms.sh'
  'p13d3|idem|tty|defer=3|scripts/set-terraform-gate.sh --target production --gate enable_restore_test_alarm --state on'
  'p14a|once+mail|tty|log|scripts/host-break-glass.sh --drill --target production'
  'p14a1|read+mail|cred|-|scripts/host-diagnostics.sh --target production alarm-events --since {SINCE<p14a} --alarm footbag-production-break-glass-host-access'
  'p14b|read+mail|tty|-|scripts/list-host-access-mints.sh --since {SINCE<p14a}'
  # The production archive is final and published, so it is not published or
  # copied again: one pull check and the replication rule are left.
  'p15c1|read|tty|-|scripts/rehearse-archive-edit.sh --target production --pull-check-only'
  'p16a|idem|tty|rerun|scripts/set-terraform-gate.sh --target production --gate enable_legacy_mirror_backup --state on'
  # The zero-logins alarm fires after two hours with no sign-in, so nothing
  # signs in between arming it and the read that it fired.
  'p13m|idem|tty|rerun|scripts/set-terraform-gate.sh --target production --gate enable_cutover_login_alarm --state on'
  'p13n|read|tty|-|scripts/send-test-alarm.sh --target production --status --expect ALARM --wait-minutes 240 --alarm footbag-production-cutover-zero-logins'
  'p13o|idem|tty|rerun|scripts/set-terraform-gate.sh --target production --gate enable_cutover_login_alarm --state off'
  'p13q|read+act|tty|-|scripts/send-test-alarm.sh --target production --status --metric LoginSuccessCount --wait-minutes 10||Login count check. Sign out of production, then sign in again at /login with your own password: only the /login form counts as a sign-in, so the session the email-verification link opened does not. This step then reads that CloudWatch counted the sign-in, which proves the login filter the zero-logins alarm rests on matches a real sign-in.'
  'p18b|read|tty|stdout=^    key:      set \(|scripts/provision-url-screening-key.sh --target staging status'
  'p18c|read|tty|stdout=^    key:      set \(|scripts/provision-url-screening-key.sh --target production status'
  # The two protections armed through their switch and read back, once the
  # Safe Browsing key they stand on reads real.
  'p18c1|once|tty|log|scripts/arming.sh --target production --switch url_screening --state armed --profile footbag-operator'
  'p18c2|read|tty|stdout=^tfvars .*: url_screening_armed = armed$ && ^SSM  \(/footbag/production/app/url_screening_armed\): armed$|scripts/arming.sh --target production --switch url_screening --status --profile footbag-operator'
  'p18c3|once|tty|log|scripts/arming.sh --target production --switch reachability --state armed --profile footbag-operator'
  'p18c4|read|tty|stdout=^tfvars .*: reachability_armed = armed$ && ^SSM  \(/footbag/production/app/reachability_armed\): armed$|scripts/arming.sh --target production --switch reachability --status --profile footbag-operator'
  'p18d|read|tty|-|npm run verify:seed-urls -- --galleries-only --safe-browsing-key-from production'
  'p18e|read+act|tty|-|npm run verify:seed-urls -- --galleries-only --check-verdicts||Gallery link verdicts. Review the links p18d flagged in curated/galleries/url_verdicts.json and commit the file; this run does not commit it. This step then reads that every gallery link carries a verdict, validated or quarantined, and that the file holds no uncommitted change.'
  'p19a|ask|-|log|Stripe live settings. In the Stripe Dashboard with Test mode off, is every setting in the runbook'"'"'s Stripe live dashboard settings step applied and read back?'
  'p21a|read|tty|-|scripts/create-stripe-endpoint.sh --target production --mode test --verify|scripts/create-stripe-endpoint.sh --target production --mode test --verify --repair'
  'p21b|read|tty|-|scripts/verify-production-release.sh'
  # Before the test key goes in, the key production holds reads as a
  # placeholder or a test key (bring-up status names each key placeholder,
  # test, live or unknown, so [pt] admits exactly the first two); a live one is
  # taken off first, with payments dark.
  'p21c1|read|cred|stdout=^ 3\. Payments +N-A +payments dark .*SSM key: [pt][a-z]*,|scripts/bringup-status.sh --target production --profile footbag-operator|scripts/activate-payments.sh --target production --profile footbag-operator --deactivate'
  'p21d|once|cred|log|scripts/activate-payments.sh --target production --profile footbag-operator'
  # Arming deploys, so the pages are read after it.
  'p21e|once|tty|log|scripts/arming.sh --target production --switch payments --state armed --profile footbag-operator'
  'p21c0|read|cred|-|npm run test:deployed -- --target production'
  # Each Stripe test-mode act is read from the platform's own rows and from
  # Stripe with the key Parameter Store holds, over everything since payments
  # were armed at p21e, so a re-run reads the act already made.
  'p21f|read+act|tty|-|scripts/verify-payment-flows.sh --target production --profile footbag-operator --flow one-time --since {SINCE<p21e}||Stripe test mode, one-time payments. Signed in as a member on the CloudFront distribution address, pay with the test cards: 4242 4242 4242 4242 for a success, a declined card, the authentication-required card, and a decline then a second card inside one checkout. Buy a membership; start another, leave it at the cancel page and choose another tier; make a donation with a note, and one with a note of the maximum length. This step then reads the payments, the tier grants and the transition ledger, and from Stripe that checkout offered cards only and the donation line item reads exactly Donation.'
  'p21g|read+act|tty|-|scripts/verify-payment-flows.sh --target production --profile footbag-operator --flow recurring-signup --since {SINCE<p21e}||Stripe test mode, recurring signup. As a member, start a recurring donation with a note. That member now holds a Stripe customer, so the renewal steps next use a different member. This step then reads that the subscription row is active with the Stripe subscription id and the member'"'"'s customer id, and from Stripe that the note is the comment on the subscription.'
  # One run, not a dry run first: --apply makes every check the dry run makes
  # before it asks for the typed APPLY, so the operator gives the member and
  # the key once.
  'p21i|once|cred|log|scripts/link-stripe-test-clock.sh --target production --member-from-tty --apply --record-dir footbag_private_repo/cutover'
  'p21j|read+act|tty|-|scripts/verify-payment-flows.sh --target production --profile footbag-operator --flow renewal --since {SINCE<p21e}||Stripe test mode, renewal. Sign in as the member p21i linked and start a recurring donation with a note, then in the Stripe Dashboard (Billing, Test clocks) advance the clock p21i printed by a year. This step then reads that the signup and the renewal each booked one payment row in the invoice currency, that the renewal row records the payment intent that settled it, that the subscription'"'"'s event watermark advanced, and from Stripe that the note is still the comment on the subscription.'
  # The dunning rehearsal is a script's act, not a person's: it gives the
  # subscription p21j renewed a card that declines, steps the clock through the
  # retries, reads Stripe cancel it, and waits until Stripe has delivered the
  # failure and the cancellation. The read then finds the platform's rows: the
  # subscription went past due on the first failure with a declined-charge work
  # item, and reached canceled as Stripe ending it.
  'p21k0|once|tty|log|scripts/rehearse-stripe-dunning.sh --target production --apply'
  'p21k|read|tty|-|scripts/verify-payment-flows.sh --target production --profile footbag-operator --flow dunning --since {SINCE<p21e}'
  # The provider-side acts are made through the Stripe API by
  # stripe-test-mode-acts.sh, which waits for each act's event to be delivered,
  # so each read follows its act directly. What only a person can do (an act on
  # the site, a payment on Stripe's hosted checkout) stays in the act text.
  'p21l0|read+act|tty|-|scripts/stripe-test-mode-acts.sh --target production --profile footbag-operator --act subscription-flags --since {SINCE<p21e}||Stripe test mode, cancellation. As a test member, start two recurring donations of different amounts from the Donate page with card 4242 4242 4242 4242 (the same amount twice reads to reconciliation as a possible double payment), then on Payment History press Cancel Recurring Donation on the older one and confirm. The newer one stays live: the next step sets, clears and pauses it at Stripe. This step then reads from Stripe that an active platform subscription with no cancellation flag and no pause is there for it.'
  'p21l1|idem|tty|rerun|scripts/stripe-test-mode-acts.sh --target production --profile footbag-operator --act subscription-flags --since {SINCE<p21e} --apply'
  'p21l|read|tty|-|scripts/verify-payment-flows.sh --target production --profile footbag-operator --flow cancellation --since {SINCE<p21e}'
  'p21m0|idem|tty|rerun|scripts/stripe-test-mode-acts.sh --target production --profile footbag-operator --act refunds --since {SINCE<p21e} --apply'
  'p21m|read|tty|-|scripts/verify-payment-flows.sh --target production --profile footbag-operator --flow refunds --since {SINCE<p21e}'
  'p21n0|read+act|tty|-|scripts/stripe-test-mode-acts.sh --target production --profile footbag-operator --act dispute --since {SINCE<p21e}||Stripe test mode, dispute. As a member, pay with the dispute test card 4000 0000 0000 0259. This step then reads from Stripe that a dispute on that platform payment is open to close.'
  'p21n1|idem|tty|rerun|scripts/stripe-test-mode-acts.sh --target production --profile footbag-operator --act dispute --since {SINCE<p21e} --apply'
  'p21n|read|tty|-|scripts/verify-payment-flows.sh --target production --profile footbag-operator --flow dispute --since {SINCE<p21e}'
  'p21y|read|tty|-|scripts/capture-stripe-golden-payloads.sh --target production --list --since {SINCE<p21f}'
  'p21z|read+act|tty|-|scripts/capture-stripe-golden-payloads.sh --target production --manifest footbag_private_repo/cutover/stripe-golden-manifest.txt --check --since {SINCE<p21f}||Golden payloads. Give Claude the listing p21y printed; Claude writes footbag_private_repo/cutover/stripe-golden-manifest.txt with one line per event to keep, in the order its flow replays: event id, what it shows, processed or duplicate or ignored, and its sequence group, separated by the bar character. Keep each flow whole, renewal invoices first. This step then checks the file against Stripe: every id is an event since p21f, and the file holds a renewal invoice.payment_succeeded, a customer.subscription.created, an invoice.payment_failed, a partial and a full charge.refunded, and a one-time payment_intent.succeeded.'
  # The checkout left at the cancel page (p21f) ends when Stripe expires
  # their sessions, which the platform sets at two hours from the top of the
  # clock hour each opened in; Stripe's notice gets five minutes more. The
  # cancel page itself only reads.
  'p21f2|read|tty|after=p21f^hour+125|scripts/verify-payment-flows.sh --target production --profile footbag-operator --flow checkout-expired --since {SINCE<p21e}'
  # Closing the test-mode stage (1 of 2): the test endpoint disabled and read
  # back disabled from Stripe. Next, p22d disarms payments; it reads the
  # endpoint again and asks for APPLY only to disarm.
  'p22c|idem|tty|rerun|scripts/create-stripe-endpoint.sh --target production --mode test --verify --expect-disabled --disable'
  'p22d|once|tty|log|scripts/arming.sh --target production --switch payments --state dark --profile footbag-operator'
  'p22e|once|cred|log|scripts/activate-payments.sh --target production --profile footbag-operator --deactivate'
  'p22f|read|cred|stdout=^ 2\. Terraform +DONE  && ^ 3\. Payments +N-A +payments dark.* SSM key: placeholder, production-live marker: [a-z]+$ && ^ 4\. Backup pipeline +DONE  && ^ 8\. Deployed runtime +DONE |scripts/bringup-status.sh --target production --profile footbag-operator'
  # After the stage's last deploy, which refuses the uncommitted fixture this
  # writes.
  'p22a|once|tty|log|scripts/capture-stripe-golden-payloads.sh --target production --manifest footbag_private_repo/cutover/stripe-golden-manifest.txt --out tests/fixtures/stripeGoldenPayloads.json'
  'p20a|read|tty|-|scripts/verify-account-baseline.sh --profile footbag-operator'
  # Both trees at parity and each applied state matching its tree.
  'p20a1|read|tty|-|scripts/verify-terraform-parity.sh'
  'p20b|read|tty|-|scripts/terraform-apply-all.sh --target production --check'
  # The host rebuild drills, with every lesson the staging drill taught. They
  # refuse a live production, where each replaces the serving host. The trees
  # must hold nothing unapplied, since a status read fails on any. Email must
  # read dark: a restored host's worker sends with the switch its snapshot
  # carries until the restore holds it, and restore-host.sh also refuses a
  # switch changed since that snapshot. Every run reaching here has deployed
  # at p04a, so the backup guards the drills prove are on the host.
  'p90a|read|tty|stdout=currently reads: false$|scripts/production-live-marker.sh --status --profile footbag-operator'
  'p90b|read|tty|-|scripts/terraform-apply-all.sh --target production --check'
  # The deploy onto the restored host refuses on these rules, by when the host
  # has been replaced.
  'p90b1|read|tty|-|scripts/verify-production-release.sh'
  'p90c|read|tty|stdout=^SSM .*email_send_armed\): dark$|scripts/arming.sh --target production --switch email --status --profile footbag-operator'
  'p90d|read|tty|-|scripts/verify-host-snapshots.sh --target production'
  'p90e|read|cred|-|scripts/bootstrap-host.sh --target production --status'
  'p90f|once+heavy|cred|log|scripts/restore-host.sh --target production'
  # CloudFront's applied origin still names the address the restored host
  # answers on.
  'p90f1|read|tty|-|scripts/enable-cloudfront.sh --target production --check'
  # A restored host starts with almost no CPU allowance and the drill never
  # waits for it, so the deploy's refusal becomes a warning.
  'p90g|once|tty|log|deploy_to_aws.sh --target production --despite-low-cpu'
  'p90g1|read|cred|-|npm run test:deployed -- --target production'
  'p90h|read|cred|-|scripts/bootstrap-host.sh --target production --status'
  'p90j|read|cred|stdout=^  Members: +[1-9][0-9]*$ && ^  Newest audit: +[0-9]{4}-|scripts/restore-db.sh --target production --drill'
  'p90k|read|tty|-|scripts/verify-alarm-mail.sh --target production --since {SINCE<p90f} --windows-file {RUNS_FILE<p90f} --unexplained footbag-production-iam-write footbag-production-alerting-disabled footbag-production-break-glass-host-access'
  # Memory on the restored host while nothing heavy runs, before the fresh
  # instance's bootstrap leans on it.
  'p90k1|read|cred|-|scripts/host-diagnostics.sh --target production memory-detail --check'
  'p90l|once|cred|log|scripts/restore-host.sh --target production --delete-old'
  # The fresh-instance rebuild stands on its own marker and email reads, taken
  # just before it, so a stop at it resumes here rather than at p90a, which
  # would take the host restore and the old-instance delete again.
  'p90l1|read|tty|stdout=currently reads: false$|scripts/production-live-marker.sh --status --profile footbag-operator'
  'p90l2|read|tty|stdout=^SSM .*email_send_armed\): dark$|scripts/arming.sh --target production --switch email --status --profile footbag-operator'
  'p90m|once|cred|log|scripts/bootstrap-host.sh --target production --replace-instance'
  # As on staging, the fresh instance comes back the way it will after go-live,
  # which also keeps the first-admin claim and the rest of pass 1's database.
  'p90n|idem+heavy+fresh|cred|cred:0=scripts/bootstrap-host.sh --target production --status|scripts/bootstrap-host.sh --target production --restore-database'
  'p90n1|read|tty|-|scripts/enable-cloudfront.sh --target production --check'
  'p90o|read|tty|-|scripts/verify-account-baseline.sh --profile footbag-operator'
  'p90q|read|tty|-|scripts/verify-alarm-mail.sh --target production --since {SINCE<p90m} --windows-file {RUNS_FILE<p90m} --unexplained footbag-production-iam-write footbag-production-alerting-disabled footbag-production-break-glass-host-access'
  # The fresh instance proved to come back hardened, wired and serving, as
  # staging's is at s11o to s11q.
  'p90q1|read|cred|-|scripts/harden-sshd.sh --target production --expect-hardened'
  'p90q2|read|cred|-|scripts/verify-host-env.sh --target production'
  'p90q3|read|cred|-|npm run test:deployed -- --target production'
  'p90r|once|tty|log|scripts/restore-bucket.sh --target production --bucket media --drill'
  'p90s|once|tty|log|scripts/restore-bucket.sh --target production --bucket archive --drill'
  # As at s13c, the fresh instance's first automatic snapshot.
  'p90t|read|tty|after=p90m@15:00+45|scripts/verify-host-snapshots.sh --target production --require-taken'
  # The daily token cleanup ran on the fresh instance, so it is read once the
  # UTC day has turned. A run the replaced instance made, carried over in the
  # restored database, is older than the replacement and does not count.
  'p90t1|read|cred|after=p90m@00:00+15|scripts/host-diagnostics.sh --target production job-runs SYS_Cleanup_Expired_Tokens --since {SINCE<p90m}'
  # The video-curation walk, by a person, read back from what it left in the
  # database. It is made on the fresh instance, and the migration cases' deploys
  # and restore must leave it standing, which p92c reads again.
  'p92|read+act|cred|-|scripts/host-diagnostics.sh --target production curation-walk --since {SINCE<p90m}||Video curation on production. Signed in as an administrator, upload an MP4 on the curator upload page, reach "Transcode succeeded.", then delete that item. Add one YouTube item, edit it, and leave it there. This step then reads that an upload since the fresh instance finished its transcode and was deleted, and that a YouTube item was added, edited and still stands.'
  # The migration cases: all of them on staging, on a copy of production; the
  # short form on production only once those passed. Staging is rebuilt without
  # that copy at the end of the pass (p91d).
  # The copy and the staging matrix are heavy on staging's small host, so its CPU
  # allowance is read first, while stopping costs nothing.
  'p91a0|read|tty|-|scripts/check-env-health.sh --target staging --burst-only --min-burst 60'
  'p91a|once|cred|log|scripts/copy-production-db.sh --target production --to-staging'
  'p91b|once|scred|log|scripts/restore-db.sh --target staging --production-copy'
  'p91c|once|scred|log|scripts/migration-case-matrix.sh --target staging'
  'p91|once|cred|log|scripts/migration-case-matrix.sh --target production'
  'p92c|read|cred|-|scripts/host-diagnostics.sh --target production curation-walk --since {SINCE<p90m}'
  'p91e|read|cred|-|scripts/load-check.sh --target production'
  # Every production alarm is proved here or by an earlier step, as the proof
  # table in scripts/lib/alarm-proofs.tsv lists: forced for real where the
  # trigger is harmless and reversible before go-live and touches no backup or
  # third party, raised by a state change otherwise. The last read compares the
  # live alarms with Terraform's own list and wants every one back at OK.
  'p94a|once+mail|cred|log|scripts/force-site-outage-alarm.sh --target production'
  'p94b|read+mail|tty|-|scripts/verify-alarm-mail.sh --target production --since {SINCE<p94a} --cycle footbag-production-cloudfront-5xx --cycle footbag-production-site-unavailable --cycle footbag-production-container-unhealthy-web'
  'p94c|once+mail|tty|log|scripts/force-dlq-alarms.sh --target production'
  'p94d|read+mail|tty|-|scripts/verify-alarm-mail.sh --target production --since {SINCE<p94c} --cycle footbag-production-ses-feedback-feed-dlq --cycle footbag-production-alarm-feed-dlq'
  'p94g|once+mail|tty|log|scripts/send-test-alarm.sh --target production --alarm footbag-production-origin-spike --alarm footbag-production-origin-latency --alarm footbag-production-high-disk --alarm footbag-production-high-cpu-warning --alarm footbag-production-high-memory-warning --alarm footbag-production-burst-capacity-low --alarm footbag-production-db-backup-stale --alarm footbag-production-db-backup-failing --alarm footbag-production-db-restore-test-stale --alarm footbag-production-db-backup-promotion-failing --alarm footbag-production-jobs-missed-run --alarm footbag-production-captcha-unavailable --alarm footbag-production-outbox-backlog --alarm footbag-production-webhook-delivery-failures --alarm footbag-production-ses-feedback-feed-age --alarm footbag-production-ses-bounce-rate --alarm footbag-production-ses-complaint-rate --alarm footbag-production-monthly-cost-exceeded --alarm footbag-production-root-account-used --alarm footbag-production-ssm-access-denied --alarm footbag-production-kms-errors --alarm footbag-production-console-auth-failure --alarm footbag-production-console-login-without-mfa --alarm footbag-production-host-snapshot-removed --alarm-prefix footbag-production-host-key-off-host- --alarm footbag-production-snapshots-hourly-replication-failed --alarm footbag-production-snapshots-daily-replication-failed --alarm footbag-production-snapshots-routine-replication-failed --alarm footbag-production-media-replication-failed --alarm footbag-production-archive-replication-failed --alarm footbag-production-archive-cold-copy-replication-failed --alarm footbag-production-media-mass-delete --alarm-prefix footbag-production-container- --alarm-prefix footbag-production-cf-function- --alarm footbag-production-high-cpu --alarm footbag-production-high-memory --alarm footbag-production-rate-limit-refusals'
  'p94h|once+mail|tty|log|scripts/send-test-alarm.sh --target production --region us-west-2 --alarm footbag-production-snapshots-routine-replication-latency --alarm footbag-production-snapshots-hourly-replication-backlog --alarm footbag-production-snapshots-daily-replication-backlog --alarm footbag-production-snapshots-routine-replication-backlog --alarm footbag-production-media-replication-backlog --alarm footbag-production-archive-replication-backlog --alarm footbag-production-archive-cold-copy-replication-backlog --alarm footbag-production-snapshots-hourly-replication-stopped'
  'p94i|read+mail|tty|-|scripts/verify-alarm-mail.sh --target production --since {SINCE<p94g} --cycle footbag-production-origin-spike --cycle footbag-production-origin-latency --cycle footbag-production-high-disk --cycle footbag-production-high-cpu-warning --cycle footbag-production-high-memory-warning --cycle footbag-production-burst-capacity-low --cycle footbag-production-db-backup-stale --cycle footbag-production-db-backup-failing --cycle footbag-production-db-restore-test-stale --cycle footbag-production-db-backup-promotion-failing --cycle footbag-production-jobs-missed-run --cycle footbag-production-captcha-unavailable --cycle footbag-production-outbox-backlog --cycle footbag-production-webhook-delivery-failures --cycle footbag-production-ses-feedback-feed-age --cycle footbag-production-ses-bounce-rate --cycle footbag-production-ses-complaint-rate --cycle footbag-production-monthly-cost-exceeded --cycle footbag-production-root-account-used --cycle footbag-production-ssm-access-denied --cycle footbag-production-kms-errors --cycle footbag-production-console-auth-failure --cycle footbag-production-console-login-without-mfa --cycle footbag-production-host-snapshot-removed --cycle-prefix footbag-production-host-key-off-host- --cycle footbag-production-snapshots-hourly-replication-failed --cycle footbag-production-snapshots-daily-replication-failed --cycle footbag-production-snapshots-routine-replication-failed --cycle footbag-production-media-replication-failed --cycle footbag-production-archive-replication-failed --cycle footbag-production-archive-cold-copy-replication-failed --cycle footbag-production-media-mass-delete --cycle footbag-production-snapshots-routine-replication-latency@us-west-2 --cycle footbag-production-snapshots-hourly-replication-backlog@us-west-2 --cycle footbag-production-snapshots-daily-replication-backlog@us-west-2 --cycle footbag-production-snapshots-routine-replication-backlog@us-west-2 --cycle footbag-production-media-replication-backlog@us-west-2 --cycle footbag-production-archive-replication-backlog@us-west-2 --cycle footbag-production-archive-cold-copy-replication-backlog@us-west-2 --cycle footbag-production-snapshots-hourly-replication-stopped@us-west-2 --cycle-prefix footbag-production-container- --cycle-prefix footbag-production-cf-function- --cycle footbag-production-high-cpu --cycle footbag-production-high-memory --cycle footbag-production-rate-limit-refusals'
  'p94j|read|tty|-|scripts/verify-alarm-inventory.sh --target production --wait-minutes 30'
  'p95|once+mail|cred|log|scripts/verify-prelive-probes.sh --target production'
  'p91d|once|tty|log|deploy_to_aws.sh --target staging --from-csv -m')

# Pass 2, production only: after the nameserver move, the go-live window
# rehearsed (runbook P2-1 to P2-9). Every stage that takes a typed APPLY reads
# the terminal, so none has a stdout proof, which would take its terminal away.
PRODUCTION_PASS2_STEPS=(
  'p2-1|once|tty|log|scripts/production-cutover.sh --target production --stage custom-domain'
  # The one Turnstile widget gains the preview name through the Cloudflare API,
  # read back; the hostnames it already carries stay.
  'p2-2|idem|tty|rerun|scripts/provision-turnstile-key.sh --target production hostnames --add preview.footbag.org'
  'p2-2a|ask|-|log|Turnstile on preview: does the widget render and complete on the preview sign-in and registration pages?'
  'p2-3a|once|tty|log|scripts/production-cutover.sh --target production --stage ses-domain'
  # The cutover deploys after it pauses mail and retires the old sender, so the
  # rules that deploy refuses on are read first.
  'p2-3a1|read|tty|-|scripts/verify-production-release.sh'
  'p2-3b|once|cred|log|scripts/ses-sender-cutover.sh --target production'
  'p2-3g|once|tty|log|scripts/mail-domain-cutover.sh --target production --stage ifpa-move'
  # With no token on the command line, the stage asks for it at the terminal:
  # the Workspace admin running this sitting reads it then from the Verify
  # domain page, keeps that page open, and clicks Confirm there, as the same
  # account, once the stage passes. Google issues the token per admin account.
  'p2-3h|once|tty|log|scripts/mail-domain-cutover.sh --target production --stage ifpa-verify --resolver 8.8.8.8'
  'p2-4a|read|tty|-|scripts/verify-mail-records.sh --stage signing --nameserver {ROUTE53_NS} --resolver 8.8.8.8 --tfvars terraform/production/terraform.tfvars'
  # Origin TLS, each step its own row. The certificate is issued and read, a
  # fresh instance is proved to restore it, and only then does anything depend
  # on it: the expiry alarm, the hop switch, the closed plaintext port and the
  # renewal through CloudFront.
  'p2-5a|idem|tty|rerun|scripts/set-terraform-gate.sh --target production --gate enable_origin_record --state on'
  'p2-5b|once|cred|log|scripts/provision-origin-tls.sh --target production'
  # The host reports a new certificate's expiry a few minutes after its issue.
  'p2-5c|read|tty|after=p2-5b+5|scripts/verify-cwagent-metrics.sh --target production --profile footbag-operator --origin-cert'
  # The fresh-instance drill passed after the certificate was issued. Once the
  # copy exists, the rebuild's bootstrap either restores the certificate from
  # it or fails, so the drill's rows reading ok after p2-5b prove a rebuilt
  # host serves it. Port 80 closes behind this, after which a rebuilt host
  # without the certificate would answer every visitor with 502.
  'p2-5d|record|-|since=p2-5b|1:p90m p90n p90o p90q p90q1 p90q2 p90q3'
  # Email is armed here, once the host drills just read, which need it dark, are
  # done.
  'p2-3e|once|tty|log|scripts/arming.sh --target production --switch email --state armed --profile footbag-operator'
  'p2-3f|read|tty|stdout=^tfvars .*: email_send_armed = armed$ && ^SSM  \(/footbag/production/app/email_send_armed\): armed$|scripts/arming.sh --target production --switch email --status --profile footbag-operator'
  # The host and one real send, read once email is armed.
  'p2-3c|read|cred|-|scripts/verify-host-env.sh --target production'
  'p2-3d|once|cred|log|scripts/verify-prod-email.sh --profile footbag-production-runtime --read-profile footbag-operator --outbox'
  'p2-5e|idem|tty|rerun|scripts/set-terraform-gate.sh --target production --gate enable_origin_cert_alarm --state on'
  'p2-5f|idem|tty|rerun|scripts/set-terraform-gate.sh --target production --gate enable_origin_https --state on'
  'p2-5g|idem|tty|rerun|scripts/set-terraform-gate.sh --target production --gate close_origin_port_80 --state on'
  'p2-5h|once|cred|log|scripts/provision-origin-tls.sh --target production --force-renewal'
  # With port 80 closed, the fence read again, now including the origin name.
  'p2-5j|read|cred|-|scripts/verify-origin-fence.sh --target production'
  # With the hop on the origin name and the fence read, the third-party
  # nip.io name leaves the values file.
  'p2-5k|idem|tty|rerun|scripts/production-cutover.sh --target production --stage nip-io-removal'
  'p2-6a|once|tty|log|scripts/production-cutover.sh --target production --stage window'
  'p2-6d|read|tty|-|scripts/verify-cutover-notice.sh --function --expect-notice --profile footbag-operator'
  'p2-7a|read|tty|-|scripts/verify-archive-edge.sh --target production --profile footbag-operator'
  'p2-7b|read|tty|-|scripts/verify-preview.sh --target production --profile footbag-operator'
  'p2-7b1|read|tty|-|scripts/smoke-security.sh --base-url https://preview.footbag.org'
  # Search Console keeps footbag.org verified while the zone serves its token.
  'p2-7d|read|tty|-|scripts/add-apex-txt-token.sh --target production --provider search-console --status'
  # The three archive cookie values on the host, which the archive walk stands
  # on: the two Terraform publishes once the archive's custom domain is on, and
  # the committed signer.
  'p2-8a|read|cred|stdout=^  PASS  published at /footbag/production/app/archive_cookie_domain: ARCHIVE_COOKIE_DOMAIN=\. && ^  PASS  published at /footbag/production/app/archive_key_pair_id: ARCHIVE_KEY_PAIR_ID=K && ^  PASS  archive cookie signer matches committed host config: ARCHIVE_COOKIE_SIGNER=.|scripts/verify-host-env.sh --target production'
  # The archive walk, by a person: the live human check on sign-in refuses a
  # scripted one.
  'p2-8b|ask|-|log|Archive walk. On preview.footbag.org, sign in as a member and open the Legacy Archive link; then sign out and reload the archive page. Did the archive open with no second sign-in, and was it refused after you signed out? Answer yes only if both are true.'
  'p2-9a0|idem|tty|rerun|scripts/provision-turnstile-key.sh --target production hostnames --add footbag.org --add www.footbag.org'
  # Before the dress rehearsal, the outbox holds nothing waiting to be sent.
  'p2-9a|read|cred|stdout=^\[\]$|scripts/host-diagnostics.sh --target production outbox-pending'
  'p2-9b|once|tty|log|scripts/production-cutover.sh --target production --stage rehearsal'
  'p2-9c|once|tty|log|deploy_to_aws.sh --target production'
  'p2-9d|read+act|tty|-|scripts/verify-dress-rehearsal.sh --target production --profile footbag-operator||Dress rehearsal (gate OR15). Have the testers walk www.footbag.org through a CloudFront edge address, as the runbook'"'"'s rehearsal step gives it. This step then reads, through an edge address with curl --resolve, that www serves the platform and the apex answers 301 to www.'
  'p2-9e|once|tty|log|scripts/production-cutover.sh --target production --stage window'
  'p2-9f|once|tty|log|deploy_to_aws.sh --target production'
  'p2-9g|read|cred|-|scripts/verify-host-env.sh --target production'
)

# The section 1 reads (p07b to p07o), taken from the pass 1 list itself so the
# commands have one home, under new ids, with the notice expected on, since
# production now rests in the window state.
pass3_reads() {
  local prefix="$1" row id
  for row in "${PRODUCTION_STEPS[@]}"; do
    id="${row%%|*}"
    [[ "$id" =~ ^p07[b-o]$ ]] || continue
    row="${prefix}${id#p07}|${row#*|}"
    printf '%s\n' "${row/--expect-live/--expect-notice}"
  done
}

# Pass 3, production only: the final pass, on the frozen commit (runbook P3-1 to
# P3-5). Every row of this run names the commit it ran at.
mapfile -t PASS3_READS_3 < <(pass3_reads p3-3-)
PRODUCTION_PASS3_STEPS=(
  # The freeze, asked before anything is built from it, then the frozen commit
  # on staging and through the full local gate with its security scan.
  'p3-0|ask|-|log|Freeze, ready? The legacy-delivery run has finished, the first certification run'"'"'s findings are closed, and both repositories are committed. Answer yes only if all three are true.'
  # The frozen schema baseline, read before the long steps: the release-candidate
  # check refuses a commit without it, and finding that only there would mean
  # deploying and testing the next commit all over again.
  'p3-0z|read|tty|-|scripts/verify-release-candidate.sh --baseline-only'
  'p3-0a|once|tty|log|deploy_to_aws.sh --target staging'
  'p3-0b|read|tty|-|run_all_tests.sh --zap --audit'
  # Release candidate frozen (gate OR26): one tagged commit through the release
  # gate, named with its tag in the cutover log, and staging deployed from it.
  # Its ok row, naming that commit, is what makes the tag count as certified,
  # and any change a deploy could ship lapses it, so each fix's own tag is
  # checked here again.
  'p3-1|read|tty|-|scripts/verify-release-candidate.sh'
  'p3-1a|read|tty|-|scripts/check-public-personal-data.sh'
  # The frozen commit's code on production, its database left alone: pass 1
  # proved a full load, and the final load makes its own checks. The deploy
  # refuses a schema with a table or column the database lacks, which would
  # need a full load here first. Then every read of it, and the testers' walk.
  'p3-3b|once|tty|log|deploy_to_aws.sh --target production'
  'p3-3b1|read|cred|-|npm run test:deployed -- --target production'
  "${PASS3_READS_3[@]}"
  'p3-2p|read|tty|-|scripts/verify-archive-edge.sh --target production --profile footbag-operator'
  'p3-2q|read|tty|-|scripts/verify-preview.sh --target production --profile footbag-operator'
  'p3-2q1|read|tty|stdout=^tfvars .*: url_screening_armed = armed$ && ^SSM  \(/footbag/production/app/url_screening_armed\): armed$|scripts/arming.sh --target production --switch url_screening --status --profile footbag-operator'
  'p3-2r|once+mail|cred|log|scripts/verify-prelive-probes.sh --target production'
  'p3-2t|ask|-|log|The prompted checklist on preview: walked, including a real sign-in?'
  'p3-3p|read|cred|-|scripts/pre-cutover-checklist.sh --target production --no-snapshot --skip-tests'
  'p3-3p1|read|tty|-|scripts/authorize-operator-address.sh --target production --verify-firewall'
  'p3-3p2|read|tty|-|scripts/verify-preflip-write.sh --target production'
  'p3-3q|read|cred|stdout=jwt_expiry_hours current=24([[:space:]].*)?$|scripts/reconcile-host-config.sh --target production --status --key jwt_expiry_hours'
  'p3-3r|read|tty|-|scripts/verify-terraform-parity.sh'
  'p3-4c|read+act|cred|-|scripts/host-diagnostics.sh --target production onboarding --admins||First administrator identity match. On preview, sign in as the administrator from pass 1 (p10a), who finished the sign-up wizard, claim step included, and check that their member page shows their own historical record (go-live plan step 13a). This step then reads that every administrator is through the wizard and linked to their historical record.'
  # The one real-money test before launch, on this database, which the final
  # load replaces: a $10 donation through the live key, its webhook resent.
  # Pass 1 left payments dark on placeholders, with the pause off, so payments
  # are paused before they are armed and never take a charge unpaused before
  # the test. After it, the endpoint is disabled and
  # payments go dark again with the live key kept: the final load resets the
  # pause, and a dark host then runs the stub, which the load's own pause
  # covers, never the live adapter. Launch day re-enables the endpoint, arms
  # and resumes, and nothing replaces a key already set. When the live
  # endpoint does not read correct, its fallback creates one, which refuses
  # while any live endpoint, disabled included, is at this environment's
  # address, or an enabled one is anywhere in the account, and says what puts
  # that right. Make the restricted live key in the
  # Dashboard before p3-4f, which asks for it; p3-4e asks for the standard
  # live secret key.
  'p3-4d|read|cred|stdout=^ 3\. Payments +N-A +payments dark .*SSM key: placeholder,|scripts/bringup-status.sh --target production --profile footbag-operator'
  'p3-4e|read|tty|-|scripts/create-stripe-endpoint.sh --target production --mode live --verify|scripts/create-stripe-endpoint.sh --target production --mode live'
  'p3-4f|once|cred|log|scripts/activate-payments.sh --target production --profile footbag-operator'
  'p3-4g|once|cred|log|scripts/restart-host.sh --target production'
  'p3-4g1|once|cred|log|scripts/payments-pause.sh --target production --pause --reason live-canary-arming'
  'p3-4h|once|tty|log|scripts/arming.sh --target production --switch payments --state armed --profile footbag-operator'
  'p3-4i|once|cred|log|scripts/payments-pause.sh --target production --resume --reason live-canary'
  'p3-4j|read+act|tty|-|scripts/verify-payment-flows.sh --target production --profile footbag-operator --flow live-canary --since {SINCE<p3-4i}||The one live $10 test. On preview, signed in as the first administrator, make a $10 one-time donation with your own real card and keep it: no refund. Then in the Stripe Dashboard, live mode, open the webhook endpoint and resend the checkout.session.completed event that donation sent. This step then reads that the donation settled once in live mode, that the resend was a duplicate and booked nothing, that it granted no tier, that its receipt went out, and that no delivery failed its signature check.'
  'p3-4k|once|cred|log|scripts/payments-pause.sh --target production --pause --reason live-canary-done'
  'p3-4l|read+act|tty|-|scripts/create-stripe-endpoint.sh --target production --mode live --verify --expect-disabled||Close the live test (1 of 2). Disable the live endpoint in the Stripe Dashboard, live mode (Developers > Webhooks > the endpoint > Disable); launch day re-enables it. This step then reads from Stripe that it is disabled, which the disarm next needs.'
  'p3-4m|once|tty|log|scripts/arming.sh --target production --switch payments --state dark --profile footbag-operator'
  'p3-4n|read|cred|stdout=^ 3\. Payments +N-A +payments dark .*SSM key: live,|scripts/bringup-status.sh --target production --profile footbag-operator'
  # The archive is already published and copied. Its replication is read, then
  # its source is switched to the bucket, one way, days before the cutover,
  # whose window only reads that the switch is made.
  'p3-6a|read|tty|-|scripts/verify-replication.sh --target production'
  'p3-6c|idem|tty|rerun|scripts/archive-source-switch.sh --target production'
)

# Pass 4, production only: the final load, while footbag.org still serves the
# legacy site, so nothing here keeps a visitor waiting: the load, its checks,
# the rollback snapshot and its drill, the production-live marker, the first
# administrator, the walk on preview, and the go decision.
PRODUCTION_PASS4_STEPS=(
  'p4-7|read|tty|stdout=^The production archive bucket is already the source of truth|scripts/archive-source-switch.sh --target production --dry-run'
  'p4-7a|read+act|cred|-|scripts/host-diagnostics.sh --target production login-capable||Remove every test account through the member account-deletion flow. This step then reads that three or fewer sign-in-capable accounts are left on production, the most the load at p4-8a allows.'
  # The members' real data goes on only with code CI has finished with, though
  # production is not marked live until after the load.
  'p4-7z|read|tty|-|scripts/verify-production-release.sh --ci-green'
  # The load resets the payments pause, and the stub checkout grants a tier
  # without payment, so the pause follows it at once; a run that stops after
  # the load began runs the pause itself (offer_owed_steps).
  'p4-8a|once|tty|log|deploy_to_aws.sh --target production --all-data -W --final-member-load'
  'p4-8b|once|cred|log|scripts/payments-pause.sh --target production --pause --reason paused-until-launch'
  'p4-8c|read|cred|-|scripts/host-diagnostics.sh --target production tier-mapping'
  'p4-8d|read|tty|-|scripts/verify-final-import.sh --target production'
  # Here, while a reload is still the way out of a failure.
  'p5-6|read|tty|-|npm run test:smoke -- --target production'
  # The rollback snapshot, then that exact artifact drilled, judged on its
  # members alone: a database just loaded may hold no audit row yet. The checklist's
  # own outbox check needs a setting no row can give, so it is left to the row
  # after; the DNS timing it also reads is proved in pass 3.
  'p4-9|once|cred|log|scripts/pre-cutover-checklist.sh --target production --skip-tests --skip-outbox --skip-dns-ttl'
  'p4-9a|read|cred|stdout=^  Members: +[1-9][0-9]*$|scripts/restore-db.sh --target production --drill --pre-flip --bucket footbag-production-db-snapshots-dr'
  'p4-9b|once|cred|log|scripts/verify-prod-email.sh --profile footbag-production-runtime --read-profile footbag-operator --outbox'
  'p4-10|read|tty|-|scripts/production-live-marker.sh --set live --dry-run --profile footbag-operator'
  'p4-10a|once|tty|log|scripts/production-live-marker.sh --set live --profile footbag-operator'
  'p4-10b|read|tty|stdout=currently reads: true$|scripts/production-live-marker.sh --status --profile footbag-operator'
  # The site reads the marker only as it starts; until then the first
  # administrator's own records would be kept as test data.
  'p4-10c|once|cred|log|scripts/restart-host.sh --target production'
  'p5-1a|read|cred|-|scripts/verify-host-env.sh --target production'
  'p5-2|read+act|cred|-|scripts/host-diagnostics.sh --target production onboarding --since {SINCE<p4-8a}||First administrator. On preview, register the first administrator at /register as an ordinary member, verify their email, finish the sign-up wizard, claim step included, and check that their member page shows their own historical record: the claim page sends anyone mid-wizard back to it. This step then reads that a member registered since the final load is verified and through the wizard. Next, p5-2a mints a one-time admin claim token and prints it here; paste it at /admin/bootstrap-claim on preview. Never paste it, or the output it is printed in, into a chat or an email; if that happens, run the same script with cleanup, then p5-2a again.'
  'p5-2a|once|tty|log|scripts/admin-bootstrap-token.sh --target production --profile footbag-operator provision'
  'p5-2b|read|tty|stdout=^ABSENT:|scripts/admin-bootstrap-token.sh --target production --profile footbag-operator status --wait-minutes 30'
  # The wizard and the record match came before the claim, at p5-2; this only
  # reads that every administrator is linked to their record.
  'p5-2c|read|cred|-|scripts/host-diagnostics.sh --target production onboarding --admins'
  # A second person who can act if the first administrator's account fails,
  # granted right after the first claim and signed in here, before the window,
  # so the window asks nothing of administrators.
  'p5-3a|ask|-|log|A second administrator. Has Julie been granted administrator on preview and signed in once?'
  # Each drill's copy must hold the claim, so it is a backup taken after the
  # final load.
  'p5-4a|read|cred|after=p5-2c+10 && stdout=^  Members: +[1-9][0-9]*$ && ^  Newest audit: +[0-9]{4}-|scripts/restore-db.sh --target production --drill --audit-action admin.bootstrap_grant --audit-since {SINCE<p5-2a}'
  'p5-4b|read|cred|after=p5-2c+25 && stdout=^  Members: +[1-9][0-9]*$ && ^  Newest audit: +[0-9]{4}-|scripts/restore-db.sh --target production --drill --bucket footbag-production-db-snapshots-dr --audit-action admin.bootstrap_grant --audit-since {SINCE<p5-2a}'
  'p5-5|read|cred|stdout=jwt_expiry_hours current=24([[:space:]].*)?$|scripts/reconcile-host-config.sh --target production --status --key jwt_expiry_hours'
  'p5-7|ask|-|log|Admin verification on preview. Have the critical flows been walked, and is every competition record the Hall of Fame director named marked deceased?'
  'p5-8|ask|-|log|Certification. Has a fresh Claude session run the go-live plan'"'"'s certification prompt for the second time, and does it read GO?'
)

# Pass 5, production only: the go, then the notice window, from the record
# switch, which puts the migration notice on footbag.org, to the last thing the
# opening waits on. Every minute of it is the notice in front of visitors, so it
# holds only what needs the moved records or the moved mail. The host moves onto
# www only once the outside mail results are in, so a failed mail test holds
# under the notice with mail and preview still working, and the mail revert
# still restores the legacy host's mail (the hold this pass offers on a stop).
PRODUCTION_PASS5_STEPS=(
  # What would stop the window part way is read before it opens. Nothing waits
  # in Terraform for the switch's apply to carry along.
  'p4-0|read|tty|-|scripts/terraform-apply-all.sh --target production --check'
  # The final load is done and live, so the notice never waits on it.
  'p4-0a|read|tty|stdout=currently reads: true$|scripts/production-live-marker.sh --status --profile footbag-operator'
  'p6-0a|read|tty|-|scripts/check-certificate-transparency.sh --domain footbag.org'
  # The release rules the deploy at p6-2c refuses on, and that it ships the last
  # certified tag with pass 3 still proving it.
  'p6-0c|read|tty|-|scripts/verify-production-release.sh --launch'
  # That deploy also refuses a host with under 20% of its CPU allowance left,
  # so a margin above that is read here, where waiting costs visitors nothing.
  'p6-0d|read|tty|-|scripts/check-env-health.sh --target production --burst-only --min-burst 30'
  'p6-0|ask|-|log|Launch. Pass 4 is finished and certification reads GO. This puts the migration notice on footbag.org. Launch now?'
  'p4-1|once|tty|log|scripts/production-cutover.sh --target production --stage record-switch'
  'p4-1a|read|tty|-|scripts/verify-cutover-notice.sh --front-door --expect-notice'
  'p4-2|ask|-|log|Workspace mail on. Has a Workspace admin turned Workspace mail on for footbag.org and ifpa.footbag.org, and have the inside tests (the three ifpa.footbag.org aliases included) and the inside certificate test passed and been recorded in the cutover log?'
  'p4-2a|once|tty|log|scripts/mail-domain-cutover.sh --target production --stage mail-day --resolver 8.8.8.8'
  # The reporting policy the mail apply just published.
  'p2-3d1|read|tty|-|scripts/verify-prod-email.sh --profile footbag-production-runtime --read-profile footbag-operator --dmarc-alignment'
  'p4-4|once|tty|log|scripts/verify-prod-email.sh --profile footbag-production-runtime --read-profile footbag-operator'
  'p4-6|once|tty|log|scripts/mail-domain-cutover.sh --target production --stage ops-alert --address ops-alert@footbag.org'
  'p4-6a|mailwalk|tty|log|scripts/confirm-alarm-subscription.sh --target production'
  # The group's three topics: one alarm that publishes to both the critical and
  # the keyless one, then one on us-west-2's.
  'p4-6b|once+mail|tty|log|scripts/send-test-alarm.sh --target production --alarm footbag-production-alerting-disabled'
  'p4-6c|once+mail|tty|log|scripts/send-test-alarm.sh --target production --region us-west-2 --alarm footbag-production-snapshots-hourly-replication-stopped'
  'p4-3|ask|-|log|Mail and alarm results. Did the outside tests pass, did admin@ pass its receive-and-reply test, did the certificate-address messages bounce, and have both watchers, Dave and Julie, had the test alarm? Yes records all four as passed.'
  # Only now does the host move onto www; the notice stays up. Mail queued under
  # the preview address drains before the pause: a paused outbox fills rather
  # than empties.
  'p6-1|read|cred|stdout=^\[\]$|scripts/host-diagnostics.sh --target production outbox-pending'
  'p6-1a|once|cred|log|scripts/outbound-mail-pause.sh --target production --pause --reason launch-base-address-change'
  'p6-2b|once|tty|log|scripts/production-cutover.sh --target production --stage launch'
  'p6-2c|once|tty|log|deploy_to_aws.sh --target production --launch-release'
)

# The hold, offered when pass 5 stops between the mail apply and the results:
# outbound mail paused, so nothing the platform sends to a footbag.org address
# bounces off the legacy host onto SES's suppression list, then the mail apply
# reverted, which restores the legacy host's mail while the mirror is still on.
# The resume, once the mail apply has run again in a later run.
PRODUCTION_PASS5_HOLD_STEPS=(
  'p5-h1|once|cred|log|scripts/outbound-mail-pause.sh --target production --pause --reason mail-hold'
  'p5-h2|once|tty|log|scripts/mail-domain-cutover.sh --target production --stage revert --resolver 8.8.8.8'
  'p5-h3|once|cred|log|scripts/outbound-mail-pause.sh --target production --resume --reason mail-reapplied'
)

# Pass 6, production only: the opening and its 48-hour close. The launch
# stage's second run opens the site, and itself refuses while the host is not
# on www or a mail or alarm result is not recorded as passed.
PRODUCTION_PASS6_STEPS=(
  'p6-2d|once|tty|log|scripts/production-cutover.sh --target production --stage launch'
  'p6-3a|read|tty|-|scripts/verify-cutover-notice.sh --front-door --expect-live'
  'p6-3b|read|cred|-|scripts/verify-host-env.sh --target production'
  'p6-3c|read|tty|-|npm run test:smoke -- --target production'
  'p6-4|once|cred|log|scripts/outbound-mail-pause.sh --target production --resume --reason launch-complete'
  'p5-3|ask|-|log|Administrators and area owners. Has each co-administrator been granted and signed in once, does every @footbag.org administrator login read clear of the suppression list, and are the six Area Owners saved and recorded in the cutover log?'
  # Each work-queue area group takes the platform's mail, before its digests
  # are turned on.
  'p4-3a|once|tty|log|scripts/verify-queue-addresses.sh --target production'
  'p6-4a|read+act|cred|-|scripts/host-diagnostics.sh --target production topic-routes||Area digests. On the System Parameters page, set all six work_queue_topic_route settings to 1. This step then reads that every one is on.'
  # Live payments. The live key has been in place since pass 3's one $10 test,
  # so this replaces no key and takes no donation.
  'p6-5a|once|tty|log|scripts/create-stripe-endpoint.sh --target production --mode live --verify --repair'
  'p6-5b|read|tty|-|scripts/create-stripe-endpoint.sh --target production --mode live --verify'
  'p6-5c|once|tty|log|scripts/arming.sh --target production --switch payments --state armed --profile footbag-operator'
  'p6-5d|once|cred|log|scripts/payments-pause.sh --target production --resume --reason launch'
  'p6-5e|read|tty|stdout=^tfvars .*: payments_armed = armed$ && ^SSM  \(/footbag/production/app/payments_armed\): armed$|scripts/arming.sh --target production --status --profile footbag-operator'
  'p6-5f|ask|-|log|Payment reconciliation. Are both earlier canary charges resolved as unmatched settlements, each with a note naming its Stripe payment id?'
  'p6-6|ask|-|log|Search engines. Does www robots.txt allow everything, is the sitemap submitted, and is the maintenance page the outage page?'
  # Two account chores no launch step stands on, kept out of the notice.
  'p6-6a|ask|-|log|Outward contacts. Are the Stripe support email, the Network Solutions contacts and the Google organization contacts all on footbag.org addresses?'
  'p6-6b|idem|tty|rerun|scripts/apply-account-baseline.sh --enable-alternate-contacts'
  # The close, 48 hours after the launch apply. Until then the read is
  # recorded as deferred, and what stands on it does not run.
  'p6-7a|read|tty|after=p6-2d+2880|scripts/verify-cutover-notice.sh --front-door --expect-live'
  'p6-7b|idem|tty|rerun|scripts/set-terraform-gate.sh --target production --gate enable_cutover_login_alarm --state off'
  'p6-7c|once|cred|log|scripts/cutover-marker-host.sh --target production --set complete'
  'p6-7d|read|cred|exit=3|scripts/cutover-marker-host.sh --target production --check-guard'
)

# What a step stands on, as "<step>:<the step it needs>" pairs. A step whose
# needed step has no ok row in this pass's section is recorded as skipped and
# not run: run without it, it acts on a state that does not exist (a restore
# onto a fresh instance nobody built) or attests to one (a question about the
# replacement), and its row would read as proof. A step not listed stands on
# nothing a blocked step does, so it runs.
# The test alarm's mail read judges the alarm s04a raised: without s04a's ok
# row there is no start time to read from.
STAGING_NEEDS="s04b:s04a"
# Each read after a host is replaced stands on that replacement. The archive is refilled and edited only once it is
# switched, and the switch is what makes an edit allowed.
STAGING_NEEDS+=" s11k1:s11j s13c:s11j s14b:s14a s14c:s14a"
# The host restore and the fresh-instance rebuild each replace the serving
# host, so each stands on a marker read (production is not live) and an email
# read (the restored host cannot resend) of this same run: the restore on p90a
# and p90c, the rebuild on p90l1 and p90l2, taken just before it.
PRODUCTION_NEEDS="p90n:p90m p90n1:p90m p90q:p90m p90f:p90a p90f:p90c p90m:p90l1 p90m:p90l2"
# The break-glass drill's site-record read judges the alarm that drill raised:
# without the drill's ok row there is no start time to read from.
PRODUCTION_NEEDS+=" p14a1:p14a"
# Each alarm-mail read judges the alarms its forcing or raising step moved:
# without that step's ok row there is no start time to read from.
PRODUCTION_NEEDS+=" p94b:p94a p94d:p94c p94i:p94g p94i:p94h"
# Production meets the migration cases only once all of them passed on staging,
# on the copy of production put there for them. The video read after them needs
# the production cases but not the walk's own read: it runs that same read
# again and fails by itself if the walk was never done, and a need on the walk,
# a read, would hold only within the run that took it, so a run resumed past
# the walk could never reach it.
PRODUCTION_NEEDS+=" p91b:p91a p91c:p91b p91:p91c p92c:p91"
# Each of these is judged from the time the restore or the rebuild ran, so
# where that step was skipped there is nothing for it to prove.
PRODUCTION_NEEDS+=" p90k:p90f p90t:p90m p90t1:p90m p92:p90m p92c:p90m"
# The Stripe test-mode stretch acts on a host holding the test key (p21d) with
# payments armed (p21e); a yes row without them would read as proof of payments
# that never ran. The renewal and dunning steps act on the member and clock p21i
# linked, and the dunning read judges the rehearsal p21k0 ran. The two payload
# reads list what Stripe sent since p21f, which is skipped without these two; a
# need on p21f itself, a read, would hold only within the run that took it.
for id in p21f p21g p21i p21j p21k0 p21k p21l0 p21l1 p21l p21m0 p21m p21n0 p21n1 p21n p21y p21z p21f2; do
  PRODUCTION_NEEDS+=" ${id}:p21d ${id}:p21e"
done
PRODUCTION_NEEDS+=" p21j:p21i p21k0:p21i p21k:p21k0"
PRODUCTION_NEEDS+=" p21l1:p21l0 p21l:p21l1 p21m:p21m0 p21n1:p21n0 p21n:p21n1"
# Closing the test-mode stage ends what its last read stands on: a disabled
# endpoint never hears a checkout expire. So while that read is deferred, the
# run carries on past the close without making it. The disarm stands on the
# read itself, not only through the endpoint's disable, which is a write a
# resume does not walk back through: a close stopped at the disarm resumes at
# the read, so it is taken again in the run that closes.
PRODUCTION_NEEDS+=" p22c:p21f2"
PRODUCTION_NEEDS+=" p22d:p21f2"
PRODUCTION_NEEDS+=" p22d:p22c p22e:p22d p22f:p22e"
# The fixture is written uncommitted into the tree, which every later rebuild's
# deploy refuses, so it is written only once the stage is closed.
PRODUCTION_NEEDS+=" p22a:p22f"
# Pass 2: the window, the checks on the real names, the walks and the dress
# rehearsal all stand on the hop from CloudFront to the origin being encrypted
# first, since each rehearses what members will use; the archive walk stands on
# the cookie values read on the host.
PRODUCTION_PASS2_NEEDS="p2-8b:p2-8a"
# The host drills need email dark, so it is armed only once they have passed.
PRODUCTION_PASS2_NEEDS+=" p2-3e:p2-5d"
# Nothing that depends on the certificate runs before a fresh instance is
# proved to restore it, and port 80 closes only behind the https-only switch.
PRODUCTION_PASS2_NEEDS+=" p2-5e:p2-5d p2-5f:p2-5d p2-5g:p2-5f p2-5h:p2-5g p2-5j:p2-5g p2-5k:p2-5j"
# What follows stands on the last origin step, the nip.io removal, which itself
# stands on the closing fence read; that step is not a read, so its row carries
# into a later run.
for id in p2-6a p2-6d p2-7a p2-7b p2-7b1 p2-7d p2-8a p2-8b p2-9a0 p2-9a p2-9b p2-9c p2-9d p2-9e p2-9f p2-9g; do
  PRODUCTION_PASS2_NEEDS+=" ${id}:p2-5k"
done
# The rehearsal's deploy and walk stand on the rehearsal having begun, and the
# return's deploy and read on the return. The return itself stands on nothing
# in the rehearsal, so a failed walk never keeps production from coming back.
PRODUCTION_PASS2_NEEDS+=" p2-9c:p2-9b p2-9d:p2-9c p2-9f:p2-9e p2-9g:p2-9f"
# Nothing is built from a freeze nobody has said is ready, nor deployed to
# staging from a commit without its frozen schema baseline.
PRODUCTION_PASS3_NEEDS="p3-0a:p3-0 p3-0a:p3-0z p3-3b:p3-0 p3-3b:p3-1"
# The live test acts on a host holding the live key (p3-4f) with payments
# paused (p3-4g1) and then armed (p3-4h); a pass row without them would read
# as proof of a charge the stub took. Going dark again stands on the endpoint
# read disabled.
PRODUCTION_PASS3_NEEDS+=" p3-4g:p3-4f p3-4h:p3-4f p3-4h:p3-4g1 p3-4i:p3-4h p3-4j:p3-4f p3-4j:p3-4h p3-4m:p3-4l"
# Going live ends the reload that recovers a failed load, so it stands on the
# loaded data's own checks and the smoke test, on the rollback snapshot and that
# snapshot's own drill, taken in this run, with payments paused over the stub.
PRODUCTION_PASS4_NEEDS="p4-8a:p4-7z p4-10a:p4-8b p4-10a:p4-8c p4-10a:p4-8d p4-10a:p5-6 p4-10a:p4-9 p4-10a:p4-9a p5-2:p4-8a p5-2b:p5-2a"
# A load run again replaces the database the steps after it acted on: the
# pause it resets, the pre-cutover snapshot and its data gates, that snapshot's
# drill, and the outbox read. So each of them, as "<step>:<the step that renews
# it>", counts only once it has run again after the load's newest row. A load
# that failed or was interrupted once its command started may already have
# replaced the database, so it renews them too.
PRODUCTION_PASS4_RENEWS="p4-8b:p4-8a p4-9:p4-8a p4-9a:p4-8a p4-9b:p4-8a"
# The records move only once production reads live and what would stop the
# window part way has been read, and nothing in the window runs without the go,
# wherever the run starts. The read that nothing waits in Terraform (p4-0) is
# not among them: a switch that stopped part way leaves its own change waiting,
# which a rerun must be free to finish.
PRODUCTION_PASS5_NEEDS="p4-1:p4-0a p4-1:p6-0a p4-1:p6-0c p4-1:p6-0d"
for id in p4-1 p4-1a p4-2 p4-2a p2-3d1 p4-4 p4-6 p4-6a p4-6b p4-6c p4-3 p6-1 p6-1a p6-2b p6-2c; do
  PRODUCTION_PASS5_NEEDS+=" ${id}:p6-0"
done
# Mail moves only to a Google that takes it. What tests the moved mail stands on
# the move, and the results are asked for only once the alarms were raised.
PRODUCTION_PASS5_NEEDS+=" p4-2a:p4-2 p4-4:p4-2a p4-3:p4-2a p4-3:p4-6b p4-3:p4-6c"
# The www move starts only on a yes to the results, wherever the run starts,
# so a failed mail test never meets a host already moved off preview. The
# sender check needs mail unpaused, so it comes before the pause; the move then
# runs in order.
PRODUCTION_PASS5_NEEDS+=" p6-1:p4-3 p6-1a:p4-4 p6-1a:p6-1 p6-2b:p6-1a p6-2c:p6-2b"
# Everything after the opening stands on it, wherever the run starts; the close
# stands on its 48-hour read.
PRODUCTION_PASS6_NEEDS="p6-4a:p4-3a p6-7b:p6-7a p6-7c:p6-7a p6-7d:p6-7c"
for id in p6-3a p6-3b p6-3c p6-4 p5-3 p4-3a p6-4a p6-5a p6-5b p6-5c p6-5d p6-5e p6-5f p6-6 p6-6a p6-6b p6-7a; do
  PRODUCTION_PASS6_NEEDS+=" ${id}:p6-2d"
done

# The staging groups, as "<name>:<id> <id> ...", for the reason the header
# gives under GROUPS. "drills" holds every step that takes staging down (the durability migration, the restore, the incident
# drills, the host rebuilds and what reads them); "proofs" holds every other
# step.
STAGING_GROUPS=(
  'proofs:s01c s01b s01d s01e s02 s02a s02b s02c s02d s02e s02e1 s02g s02h s02i s02f s03 s04a s04b s04c s04d s04e s08a s08b s08c s08d s08e s09e s09f s09g s09h s12 s13e s13f s13g s13h s13i s13j s14a s14b s14c s95'
  'drills:s05b s05c s05e s06 s07d s10a s11a s11b s11c s11d s11e s11g s11h s11i s11j s11k s11k1 s11l s11m s11n s11o s11p s11q s11w s13a s13b s13c s13d s13k s13l s13m s13n s13o s13p s13q s13r s13s s13t s13u s13v'
)

case "${TARGET}:${PASS}" in
  staging:1)    STEPS=("${STAGING_STEPS[@]}");          NEEDS_PAIRS="$STAGING_NEEDS"; GROUPS_LIST=("${STAGING_GROUPS[@]}") ;;
  production:1) STEPS=("${PRODUCTION_STEPS[@]}");       NEEDS_PAIRS="$PRODUCTION_NEEDS"; GROUPS_LIST=() ;;
  production:2) STEPS=("${PRODUCTION_PASS2_STEPS[@]}"); NEEDS_PAIRS="$PRODUCTION_PASS2_NEEDS"; GROUPS_LIST=() ;;
  production:3) STEPS=("${PRODUCTION_PASS3_STEPS[@]}"); NEEDS_PAIRS="$PRODUCTION_PASS3_NEEDS"; GROUPS_LIST=() ;;
  production:4) STEPS=("${PRODUCTION_PASS4_STEPS[@]}"); NEEDS_PAIRS="$PRODUCTION_PASS4_NEEDS"; GROUPS_LIST=() ;;
  production:5) STEPS=("${PRODUCTION_PASS5_STEPS[@]}"); NEEDS_PAIRS="$PRODUCTION_PASS5_NEEDS"; GROUPS_LIST=() ;;
  production:6) STEPS=("${PRODUCTION_PASS6_STEPS[@]}"); NEEDS_PAIRS="$PRODUCTION_PASS6_NEEDS"; GROUPS_LIST=() ;;
esac
# Steps run only when a stop or a later run offers them, never in the list's
# own order: pass 5's hold and its resume.
OFFER_STEPS=()
[[ "${TARGET}:${PASS}" == production:5 ]] && OFFER_STEPS=("${PRODUCTION_PASS5_HOLD_STEPS[@]}")
declare -A NEEDS=()
# Every pair names two steps of this pass. A pair with a step this pass lacks,
# or two pairs run together, gates nothing, and the step it was written to hold
# back would run unguarded; so the list is refused before anything runs.
# bad_need_pair <pairs>: prints the first pair not naming two steps of STEPS,
# and fails, or prints nothing.
bad_need_pair() {
  local -A ids=()
  local rec pair
  for rec in "${STEPS[@]}"; do ids["${rec%%|*}"]=1; done
  for pair in $1; do
    if [[ "$pair" != *:* || -z "${ids[${pair%%:*}]:-}" || -z "${ids[${pair#*:}]:-}" ]]; then
      printf '%s' "$pair"
      return 1
    fi
  done
}
if ! bad="$(bad_need_pair "$NEEDS_PAIRS")"; then
  echo "ERROR: the ${TARGET} pass ${PASS} needs list holds '${bad}', which does not name two of its steps." >&2
  exit 2
fi
for pair in $NEEDS_PAIRS; do
  NEEDS["${pair%%:*}"]="${NEEDS[${pair%%:*}]:+${NEEDS[${pair%%:*}]} }${pair#*:}"
done
# The steps a newer run of another makes owed again, held to the same check.
RENEWS_PAIRS=""
[[ "${TARGET}:${PASS}" == production:4 ]] && RENEWS_PAIRS="$PRODUCTION_PASS4_RENEWS"
if ! bad="$(bad_need_pair "$RENEWS_PAIRS")"; then
  echo "ERROR: the ${TARGET} pass ${PASS} renews list holds '${bad}', which does not name two of its steps." >&2
  exit 2
fi
declare -A RENEWED_BY=()
for pair in $RENEWS_PAIRS; do
  RENEWED_BY["${pair%%:*}"]="${RENEWED_BY[${pair%%:*}]:+${RENEWED_BY[${pair%%:*}]} }${pair#*:}"
done

# A list with groups puts every one of its steps in exactly one group: a step
# in none is never run by any group sitting, one in two runs in both, and a
# name the list lacks stands for a step that was renamed or removed. So a bad
# group list is refused before anything runs, as a bad needs list is.
# bad_group: prints what is wrong with GROUPS_LIST against STEPS, and fails,
# or prints nothing.
bad_group() {
  (( ${#GROUPS_LIST[@]} )) || return 0
  local -A ids=() owner=()
  local rec entry id
  for rec in "${STEPS[@]}"; do ids["${rec%%|*}"]=1; done
  for entry in "${GROUPS_LIST[@]}"; do
    for id in ${entry#*:}; do
      if [[ -z "${ids[$id]:-}" ]]; then printf "group %s names '%s', which is no step of the list" "${entry%%:*}" "$id"; return 1; fi
      if [[ -n "${owner[$id]:-}" ]]; then printf "'%s' is in both the %s and the %s group" "$id" "${owner[$id]}" "${entry%%:*}"; return 1; fi
      owner["$id"]="${entry%%:*}"
    done
  done
  for rec in "${STEPS[@]}"; do
    id="${rec%%|*}"
    [[ -n "${owner[$id]:-}" ]] || { printf "'%s' is in no group" "$id"; return 1; }
  done
}
if ! bad="$(bad_group)"; then
  echo "ERROR: the ${TARGET} group list is wrong: ${bad}." >&2
  exit 2
fi
GROUP_IDS=""
if [[ -n "$GROUP" ]]; then
  for entry in "${GROUPS_LIST[@]}"; do
    [[ "${entry%%:*}" == "$GROUP" ]] && GROUP_IDS=" ${entry#*:} "
  done
  if [[ -z "$GROUP_IDS" ]]; then
    names=""; for entry in "${GROUPS_LIST[@]}"; do names+="${names:+, }${entry%%:*}"; done
    echo "ERROR: --group '${GROUP}' is no group of the ${TARGET} list (${names})." >&2
    exit 2
  fi
fi

# One record into the step fields.
S_ID=""; S_KIND=""; S_STDIN=""; S_PROOF=""; S_AFTER=""; S_CMD=""; S_FALLBACK=""; S_MAIL=0; S_HEAVY=0; S_FRESH=0
parse_step() {
  IFS='|' read -r S_ID S_KIND S_STDIN S_PROOF S_CMD S_FALLBACK S_ACT <<<"$1"
  S_MAIL=0; S_HEAVY=0; S_FRESH=0; S_AFTER=""
  # A read that follows a person's act carries the act's instruction in its
  # seventh field; only such a read has one.
  if [[ "$S_KIND" == *+act ]]; then S_KIND="${S_KIND%+act}"; else S_ACT=""; fi
  # A wait leading another proof is split off, so the proof after it judges
  # the step exactly as it would alone.
  if [[ "$S_PROOF" == after=* ]]; then
    S_AFTER="${S_PROOF%% && *}"; S_AFTER="${S_AFTER#after=}"
    if [[ "$S_PROOF" == *" && "* ]]; then S_PROOF="${S_PROOF#* && }"; else S_PROOF="-"; fi
  fi
  if [[ "$S_KIND" == *+fresh* ]]; then S_KIND="${S_KIND/+fresh/}"; S_FRESH=1; fi
  if [[ "$S_KIND" == *+heavy* ]]; then S_KIND="${S_KIND/+heavy/}"; S_HEAVY=1; fi
  if [[ "$S_KIND" == *+mail ]]; then S_KIND="${S_KIND%+mail}"; S_MAIL=1; fi
}

# A heavy step (a host rebuild, a restore, a fresh instance's bootstrap) starts
# only with no critical alarm firing, and is followed by a read that its own
# expected alarms have cleared, since an alarm fired during a long run is only
# email unless the run stops on it. The read before it waits for an alarm the
# step before raised to clear. The CPU burst capacity left is printed and judges
# nothing: every heavy step runs on a host just built, whose allowance is
# spent, and the recovery it rehearses could not wait half a day for it.
# A fresh instance's bootstrap also lets the backup alarms through before it
# and waits longer after it, for the reason the header gives under "+fresh".
health_before() {
  printf 'scripts/check-env-health.sh --target %s --allow-site-down' "$TARGET"
  (( S_FRESH )) && printf ' --fresh-instance'
  printf ' --alarms-only --report-burst --wait-minutes 15'
}
health_after() {
  local minutes=10
  (( S_FRESH )) && minutes=25
  # The burst capacity left is printed, judging nothing, so a drill on staging
  # measures what a heavy step spends.
  printf 'scripts/check-env-health.sh --target %s --alarms-only --report-burst --wait-minutes %s' "$TARGET" "$minutes"
}
# The alarms a heavy step is expected to trip are muted for it, so the one that
# matters is not buried in their mail. Every way the run ends lifts it, an
# interrupt included; it also ends on its own after four hours, longer than the
# longest heavy step yet seen (a fresh instance's bootstrap at baseline CPU ran
# two), so only a run killed outright leaves it standing that long. A mute that
# cannot be made is a warning.
# After a heavy step that finished, the lift waits up to 15 minutes for the
# muted alarms to read OK. The health read before it waits only for critical
# alarms, and lifting a mute while a muted alarm still reads ALARM makes
# CloudWatch run that alarm's actions, mailing what the mute was for. A run
# that stops or is interrupted lifts at once.
UNMUTE_WAIT_MINUTES=15
mute_cmd()   { printf 'scripts/mute-expected-alarms.sh --target %s --minutes 240' "$TARGET"; }
# unmute_cmd [wait-minutes]
unmute_cmd() {
  printf 'scripts/mute-expected-alarms.sh --target %s --clear' "$TARGET"
  [[ -z "${1:-}" ]] || printf ' --wait-minutes %s' "$1"
}
HEAVY_MUTED=0
# run_aside <command>: a child whose failure is this run's warning, not its stop.
run_aside() {
  local report rc=0 level="${2:-warn}"
  resolve_command "$1"
  report="$(new_report)"
  run_child tty "$report" "" "${CMD_WORDS[@]}" || rc=$?
  if (( rc == 0 )); then hand_on "$report"
  elif [[ "$level" == error ]]; then hand_on "$report"; cr_error "${1} exited ${rc}"
  else hand_on "$report" warn; cr_warn "${1} exited ${rc}"; fi
  rm -f -- "$report"
}
# A failed unmute is an error, not a warning: the expected alarms stay muted
# until the rule's window ends, so a real fault in that time pages nobody.
# unmute_if_muted [wait-minutes]
unmute_if_muted() {
  (( HEAVY_MUTED )) || return 0
  HEAVY_MUTED=0
  run_aside "$(unmute_cmd "${1:-}")" error
}

# The resume command a stop prints, carrying the run's own --to-step so a
# resumed stretch ends where it was meant to. A group run resumes as the same
# group with --changed, which takes up every step of it not yet recorded ok
# (the stopped one among them) and none it has just done, whether or not the
# stopped run had --changed itself: without it, the resumed run would repeat
# the group's one-time acts from its start.
# Production's password is typed, never redirected, so its line names no file.
resume_line() {
  local redirect="< <credential file> "
  [[ "$TARGET" == production ]] && redirect=""
  if [[ -n "$GROUP" ]]; then
    echo "  ${redirect}bash scripts/production-readiness-sitting.sh --target ${TARGET} --group ${GROUP} --changed"
    return 0
  fi
  local pass_flag=""
  (( PASS == 1 )) || pass_flag=" --pass ${PASS}"
  echo "  ${redirect}bash scripts/production-readiness-sitting.sh --target ${TARGET}${pass_flag} --from-step $1${TO_STEP:+ --to-step ${TO_STEP}}"
}

index_of() {
  local i
  for i in "${!STEPS[@]}"; do
    parse_step "${STEPS[$i]}"
    [[ "$S_ID" == "$1" ]] && { printf '%s' "$i"; return 0; }
  done
  return 1
}

FIRST=0
LAST=$(( ${#STEPS[@]} - 1 ))
if [[ -n "$FROM_STEP" ]]; then
  FIRST="$(index_of "$FROM_STEP")" || { echo "ERROR: --from-step '${FROM_STEP}' is no step of the ${TARGET} list." >&2; exit 2; }
fi
if [[ -n "$TO_STEP" ]]; then
  LAST="$(index_of "$TO_STEP")" || { echo "ERROR: --to-step '${TO_STEP}' is no step of the ${TARGET} list." >&2; exit 2; }
fi
(( FIRST <= LAST )) || { echo "ERROR: --from-step comes after --to-step." >&2; exit 2; }

# The steps this run takes, by index: the stretch FIRST to LAST, or with
# --group the group's own steps, which need not be one stretch. --changed
# narrows a group further once the log can be read.
declare -A IN_RUN=()
for (( i = FIRST; i <= LAST; i++ )); do
  if [[ -z "$GROUP" || "$GROUP_IDS" == *" ${STEPS[$i]%%|*} "* ]]; then IN_RUN[$i]=1; fi
done
in_run() { [[ -n "${IN_RUN[$1]:-}" ]]; }
# next_in_run <index>: the next index after <index> this run takes; fails when
# there is none.
next_in_run() {
  local j
  for (( j = $1 + 1; j <= LAST; j++ )); do in_run "$j" && { printf '%s' "$j"; return 0; }; done
  return 1
}

# shellcheck source=lib/closing-report.sh
source "${REPO_ROOT}/scripts/lib/closing-report.sh"

# ── Dry run: list, touch nothing ─────────────────────────────────────────────
if [[ "$MODE" == dry ]]; then
  echo "The ${TARGET} pass ${PASS}${GROUP:+, group ${GROUP}}, in order (nothing is run, read or written):"
  for (( i = FIRST; i <= LAST; i++ )); do
    in_run "$i" || continue
    parse_step "${STEPS[$i]}"
    kind="$S_KIND"; (( S_HEAVY )) && kind+="+heavy"; (( S_FRESH )) && kind+="+fresh"; (( S_MAIL )) && kind+="+mail"
    # The act goes on a line of its own with no id, as a heavy step's health
    # reads do, so each step id is listed once.
    [[ -n "$S_ACT" ]] && kind+="+act" && printf '  %-5s %-9s %s\n' "" "act" "$S_ACT"
    (( S_HEAVY )) && printf '  %-5s %-9s %s\n' "" "before" "$(health_before)" "" "mute" "$(mute_cmd)"
    case "$S_KIND" in
      ask|blocked) printf '  %-5s %-9s %s\n' "$S_ID" "$kind" "$S_CMD" ;;
      record) printf '  %-5s %-9s %s\n' "$S_ID" "$kind" "the log shows pass ${S_CMD%%:*}'s ${S_CMD#*:} passed since ${S_PROOF#since=} finished" ;;
      *) printf '  %-5s %-9s %s%s\n' "$S_ID" "$kind" "$(case "$S_STDIN" in cred) echo '[password on stdin] ' ;; scred) echo '[staging password on stdin] ' ;; esac)" "$S_CMD" ;;
    esac
    (( S_HEAVY )) && printf '  %-5s %-9s %s\n' "" "after" "$(health_after)" "" "unmute" "$(unmute_cmd "$UNMUTE_WAIT_MINUTES")"
  done
  if (( ${#OFFER_STEPS[@]} )); then
    echo "Offered only by a stop or a later run, never in order: the mail hold and its resume:"
    for k in "${OFFER_STEPS[@]}"; do
      parse_step "$k"
      printf '  %-5s %-9s %s%s\n' "$S_ID" "$S_KIND" "$([[ "$S_STDIN" == cred ]] && echo '[password on stdin] ')" "$S_CMD"
    done
  fi
  cr_unproved "every step (a dry run runs nothing)"
  cr_finish
fi

# ── Preflight ────────────────────────────────────────────────────────────────
# shellcheck source=lib/terminal.sh
source "${REPO_ROOT}/scripts/lib/terminal.sh"
# shellcheck source=lib/aws-profile.sh
source "${REPO_ROOT}/scripts/lib/aws-profile.sh"
# shellcheck source=lib/aws-identity.sh
source "${REPO_ROOT}/scripts/lib/aws-identity.sh"
# For the {ROUTE53_NS} placeholder.
# shellcheck source=lib/terraform-output.sh
source "${REPO_ROOT}/scripts/lib/terraform-output.sh"

SITTING_VERDICT=""
# A run that met an error is a failure whatever else it left pending, so a
# caller branching on "pending" never carries on past one.
sitting_verdict() {
  if [[ -n "$SITTING_VERDICT" ]] && ! { (( $1 > 0 )) && [[ "$SITTING_VERDICT" == PENDING* ]]; }; then
    printf '%s' "$SITTING_VERDICT"
  else
    printf '%s' "$3"
  fi
}
# The steps this run passed over, each a reason the pass is not done.
BLOCKED=(); SKIPPED=(); DEFERRED=()
# The result an idem step's defer=<codes> exit is recorded with.
NOT_YET_RESULT="deferred (its outcome cannot be proved yet)"
cr_verdict_with sitting_verdict

HAVE_CRED=0
SUDO_PASS=""
# --lapsed-since reads the cutover log and the tree alone: it asks nothing,
# takes no credential and reaches no AWS, so a deploy can ask it unattended.
if [[ "$MODE" != lapsed ]]; then
  terminal_present || cr_die "no terminal to ask on: run this from an interactive shell"

  if [[ "$MODE" == run ]]; then
    # On production this asks once at the terminal; every cred step is then
    # handed what it was given.
    require_operator_stdin "scripts/production-readiness-sitting.sh --target ${TARGET}" "footbag-${TARGET}" "$TARGET" || exit 1
    HAVE_CRED=1
  elif [[ "$TARGET" == production ]]; then
    # Production's password is never filed, so a status read asks for it once at
    # the terminal for the reads that need the host. Giving none is allowed: the
    # status is then read without those reads, as it is with no password.
    acquire_rc=0
    operator_password_acquire "footbag-${TARGET}" optional || acquire_rc=$?
    case "$acquire_rc" in
      0) HAVE_CRED=1 ;;
      3) echo "No production host sudo password was given, so the status skips the reads that need the host." >&2 ;;
      *) exit 1 ;;
    esac
  elif [[ ! -t 0 ]]; then
    # A credential file whose only line has no trailing newline still holds the
    # password: read returns non-zero at the end of input but keeps what it read.
    IFS= read -r SUDO_PASS || [[ -n "$SUDO_PASS" ]] || SUDO_PASS=""
    [[ -n "$SUDO_PASS" ]] && HAVE_CRED=1
  fi
  exec 0</dev/null

  aws_profile_ensure || cr_die "no AWS identity could be settled; nothing was run"
  aws_identity_require_direct_user footbag-operator || cr_die "this pass runs only as the footbag-operator IAM user"
fi

[[ -f "$LOG" ]] || cr_die "no cutover log at ${LOG}: the private operations checkout is missing"
# Every row names the commit it ran at, so a run needs one to name.
if [[ "$MODE" == run ]] && ! git -C "$ROOT" --no-optional-locks rev-parse --verify -q HEAD >/dev/null 2>&1; then
  cr_die "${ROOT} is not a git checkout with a commit, so no row could name the code it ran"
fi

SCRATCH="$(mktemp -d)"
cr_cleanup rm -rf -- "$SCRATCH"

# One run at a time writes the cutover log, whichever target it runs: two runs
# at once interleave their steps and rewrite the log over each other's rows. The
# lock is a directory, made atomically, holding the owner's process id; a lock
# whose process is gone (a run killed outright) is taken over. A listing or a
# status read writes nothing and takes no lock.
# The lock is built whole, its owner's process id inside, and renamed into
# place in one step, so no run ever sees it without its owner: a rename onto a
# lock that exists fails, since the lock is never empty. A stale lock is renamed
# aside before it is removed, so of two runs taking it over only the one whose
# rename lands goes on, and a lock that turns out not to be the stale one judged
# is put back.
if [[ "$MODE" == run ]]; then
  LOCK_DIR="${TMPDIR:-/tmp}/footbag-sitting-$(readlink -f -- "$LOG" | sha256sum | cut -c1-16).lock"
  lock_new="$(mktemp -d "${LOCK_DIR}.new.XXXXXX")" \
    || cr_die "could not prepare the cutover log's run lock beside ${LOCK_DIR}"
  printf '%s\n' "$$" > "${lock_new}/pid"
  if ! mv -T -- "$lock_new" "$LOCK_DIR" 2>/dev/null; then
    holder=""
    [[ -r "${LOCK_DIR}/pid" ]] && holder="$(<"${LOCK_DIR}/pid")"
    if [[ "$holder" =~ ^[0-9]+$ ]] && kill -0 "$holder" 2>/dev/null; then
      rm -rf -- "$lock_new"
      cr_die "another sitting run (process ${holder}) is writing ${LOG}; wait for it to end, or stop it, before starting this one"
    fi
    aside="${LOCK_DIR}.stale.$$"
    if ! mv -T -- "$LOCK_DIR" "$aside" 2>/dev/null; then
      rm -rf -- "$lock_new"
      cr_die "another sitting run took over the stale run lock at ${LOCK_DIR} first; wait for it to end before starting this one"
    fi
    moved=""
    [[ -r "${aside}/pid" ]] && moved="$(<"${aside}/pid")"
    if [[ "$moved" != "$holder" ]]; then
      mv -T -- "$aside" "$LOCK_DIR" 2>/dev/null \
        || cr_error "the run lock of process ${moved:-unknown} could not be put back at ${LOCK_DIR}; it is at ${aside}"
      rm -rf -- "$lock_new"
      cr_die "another sitting run (process ${moved:-unknown}) took the run lock while this one was taking it over; wait for it to end before starting this one"
    fi
    echo "NOTE: taking over the run lock of a sitting run that is no longer running (${holder:-no process recorded})." >&2
    rm -rf -- "$aside"
    mv -T -- "$lock_new" "$LOCK_DIR" 2>/dev/null || {
      rm -rf -- "$lock_new"
      cr_die "another sitting run took the cutover log's run lock at ${LOCK_DIR} first; wait for it to end before starting this one"
    }
  fi
  cr_cleanup rm -rf -- "$LOCK_DIR"
fi

# ── The log ──────────────────────────────────────────────────────────────────
now_utc() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# A cell: no control characters, no table break, at most 300 characters, room
# for the row's commit prefix and the step's own notes after it.
cell() {
  local s
  s="$(printf '%s' "$1" | tr -d '\000-\037\177')"
  s="${s:0:300}"
  printf '%s' "${s//|/\\|}"
}

ensure_section() {
  grep -qxF -- "$SECTION" "$LOG" && return 0
  printf '\n%s\n\nOne row per step, written by the sitting script as each step ends.\n\n%s\n%s\n' \
    "$SECTION" \
    '| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |' \
    '|---|---|---|---|---|---|---|' >> "$LOG"
}

declare -A STARTED=() FINISHED=()

# ── What a step runs ─────────────────────────────────────────────────────────
# watched_paths <command>: fills WATCHED with the pathspecs holding the code a
# step's command runs, read from the tree as it stands. For a script: the
# script, its own halves (scripts/internal/<stem>*), and every script under
# scripts, scripts/lib or scripts/internal, or deploy_to_aws.sh, that it
# names, and so on through each file so named, so a script a step hands off
# to (the bootstrap's restore, deploy and agent install) is watched as surely
# as one it sources. A name counts whether it is sourced, sent to a host or shipped, so
# a remote half a script sends is traced as surely as a library it sources.
# Host configuration comes in only when a traced file refers to it:
# ops/tool-versions.env for "tool-versions", ops/systemd for "ops/systemd",
# all of ops for a shipped "ops/***". What a traced file reads besides code
# comes in the same way: all of terraform when it refers to "terraform/" (the
# values files, the outputs, the configuration it checks), and all of database
# when it refers to "database/" (the schema and the migrations), since a step
# reading either proves nothing once it has changed. The trace fails closed: a traced file
# that sources what no name in it spells (a variable, a glob), or a file that
# cannot be read, brings in all of scripts/lib and ops. The deploy watches its
# own scripts, their halves, the container build and the release it ships (the
# application, its dependencies and its migrations), and traces from each of
# its scripts; a deploy that builds its database in the run (--all-data,
# --from-csv, --public-data) also watches what that load reads: the loaders,
# the pipeline and the committed data under legacy_data, freestyle and curated.
# A command naming none of these watches nothing, and WATCHED is empty.
declare -A TRACE_NAMES=() TRACE_FILE=()
TRACE_LOADED=0
trace_load() {
  (( TRACE_LOADED )) && return 0
  local f
  for f in "${ROOT}"/scripts/*.sh "${ROOT}"/scripts/lib/*.sh "${ROOT}"/scripts/internal/* "${ROOT}"/deploy_to_aws.sh; do
    [[ -f "$f" ]] || continue
    TRACE_NAMES["${f##*/}"]+="${TRACE_NAMES[${f##*/}]:+ }${f#"${ROOT}"/}"
  done
  TRACE_LOADED=1
}
# trace_file <path>: sets TRACE_OUT, read once per file and then from memory,
# to the words of the file that could be names, then a line per flag: F-all
# for a source line that names no file, F-tool, F-systemd and F-ops for the
# host configuration it refers to, F-terraform and F-database for the
# infrastructure and schema it reads. A comment runs nothing, so a script one only
# mentions is not counted; a "# shellcheck source=" line names a file the code
# sources, so it is.
TRACE_OUT=""
trace_file() {
  if [[ -z "${TRACE_FILE[$1]+set}" ]]; then
    if [[ -f "${ROOT}/$1" && -r "${ROOT}/$1" ]]; then
      TRACE_FILE["$1"]="$(awk '
        /^[[:space:]]*#/ && !/^[[:space:]]*# shellcheck source=/ { next }
        index($0, "tool-versions") { f["F-tool"] = 1 }
        index($0, "ops/systemd") { f["F-systemd"] = 1 }
        index($0, "ops/***") { f["F-ops"] = 1 }
        index($0, "terraform/") { f["F-terraform"] = 1 }
        index($0, "database/") { f["F-database"] = 1 }
        $0 !~ /^[[:space:]]*#/ {
          # A source command, where a command starts, names its file when a
          # word ending in .sh or .env follows it on the line and its first
          # word holds no glob. The word "source" in prose or as an argument
          # is not a command, and is not read as one.
          line = $0
          while (match(line, /(^|[;&|({]|(^|[^A-Za-z0-9_])(then|do|else))[[:space:]]*(source|\.)[[:space:]]+/)) {
            rest = substr(line, RSTART + RLENGTH)
            if (substr(line, RSTART, RLENGTH) ~ /\.[[:space:]]+$/ && rest !~ /^(["$~]|\/[^\/]|\.\.?\/)/) { line = rest; continue }
            if (rest !~ /[A-Za-z0-9_-]\.(sh|env)/ || rest ~ /^[^[:space:]]*\*/) f["F-all"] = 1
            line = rest
          }
        }
        { n = split($0, a, /[^A-Za-z0-9_.-]+/); for (i = 1; i <= n; i++) if (a[i] ~ /\./) w[a[i]] = 1 }
        END { for (k in w) print k; for (k in f) print k }' "${ROOT}/$1")" || TRACE_FILE["$1"]="F-all"
    else
      TRACE_FILE["$1"]="F-all"
    fi
  fi
  TRACE_OUT="${TRACE_FILE[$1]}"
}
# Files no deploy ships and no step reads: the documentation.
NOT_DEPLOYED=(':(exclude)docs' ':(exclude,glob)*.md' ':(exclude)LICENSE')
WATCHED=()
watched_paths() {
  local w stem f tok i=0 all=0 tool=0 systemd=0 ops=0 terraform=0 database=0
  local -a queue=()
  local -A seen=() listed=()
  WATCHED=()
  trace_load
  for w in $1; do
    case "$w" in
      deploy_to_aws.sh)
        # The deploy's own scripts and the container build, and the release it
        # ships: the application, its dependencies and the migrations it runs.
        WATCHED+=(deploy_to_aws.sh ':(glob)scripts/deploy-*.sh' ':(glob)scripts/internal/deploy-*' docker
          src ifpa package.json package-lock.json tsconfig.json .dockerignore database/migrations database/schema.sql)
        # A deploy that builds its database in the run also runs the loaders
        # and the pipeline over the committed data, so all of them are its
        # inputs.
        case " $1 " in
          *" --all-data "*|*" --from-csv "*|*" --public-data "*) WATCHED+=(legacy_data freestyle curated) ;;
        esac
        queue+=(deploy_to_aws.sh)
        for f in "${ROOT}"/scripts/deploy-*.sh "${ROOT}"/scripts/internal/deploy-*; do
          [[ -f "$f" ]] && queue+=("${f#"${ROOT}"/}")
        done ;;
      scripts/*.sh|legacy_data/*.sh)
        stem="${w##*/}"; stem="${stem%.sh}"
        WATCHED+=("$w" ":(glob)scripts/internal/${stem}*")
        if [[ "$stem" == verify-production-release ]]; then WATCHED+=(scripts/lib/production-release-gate.sh); fi
        # The release-candidate check certifies the commit itself, so any
        # change a deploy could ship, documentation aside, is a new commit for
        # it to certify, under a tag of its own. Its --baseline-only read
        # certifies nothing and reads only the schema files and the replay
        # check, so it lapses only when they, or its own scripts, change.
        if [[ "$stem" == verify-release-candidate ]]; then
          case " $1 " in
            *" --baseline-only "*) WATCHED+=(scripts/ci/check_schema_baseline.sh) ;;
            *) WATCHED+=(. "${NOT_DEPLOYED[@]}") ;;
          esac
        fi
        queue+=("$w")
        for f in "${ROOT}/scripts/internal/${stem}"*; do
          [[ -f "$f" ]] && queue+=("${f#"${ROOT}"/}")
        done ;;
      # npm run test:deployed runs scripts/test-deployed.sh over the suite.
      test:deployed)
        WATCHED+=(tests/e2e/deployed scripts/test-deployed.sh)
        queue+=(scripts/test-deployed.sh) ;;
    esac
  done
  while (( i < ${#queue[@]} )); do
    f="${queue[$i]}"; i=$(( i + 1 ))
    [[ -n "${seen[$f]:-}" ]] && continue
    seen["$f"]=1
    trace_file "$f"
    while IFS= read -r tok; do
      case "$tok" in
        F-all) all=1 ;;
        F-tool) tool=1 ;;
        F-systemd) systemd=1 ;;
        F-ops) ops=1 ;;
        F-terraform) terraform=1 ;;
        F-database) database=1 ;;
        '') ;;
        *)
          [[ -n "${TRACE_NAMES[$tok]:-}" ]] || continue
          for w in ${TRACE_NAMES[$tok]}; do
            [[ -n "${listed[$w]:-}" ]] && continue
            # The release rules decide whether a deploy may start, not what it
            # does, so a change to them lapses only a step that runs the check
            # of them itself.
            case "$w" in scripts/lib/production-release-gate.sh|scripts/verify-production-release.sh) continue ;; esac
            listed["$w"]=1
            WATCHED+=("$w"); queue+=("$w")
          done ;;
      esac
    done <<<"$TRACE_OUT"
  done
  (( ${#WATCHED[@]} )) || return 0
  (( terraform )) && WATCHED+=(terraform)
  (( database )) && WATCHED+=(database)
  if (( all )); then WATCHED+=(scripts/lib ops); return 0; fi
  if (( ops )); then WATCHED+=(ops)
  else
    (( tool )) && WATCHED+=(ops/tool-versions.env)
    (( systemd )) && WATCHED+=(ops/systemd)
  fi
  return 0
}

# Which code a row was written by: the commit, how many paths differ from it,
# and a fingerprint of those differences. The deploy ships the working tree, so
# a commit alone does not name the code that ran; the fingerprint covers every
# tracked change and every untracked, unignored file by content. Both are taken
# over what the step runs (WATCHED), so a stray file elsewhere in the tree
# neither counts nor moves the fingerprint, and such a row says so with
# "(what it runs)" after the fingerprint; a step that runs no traced code is
# taken over the whole tree, as every row once was, and carries no mark. Read
# with no optional locks, so a row never contends with the operator's own git
# work. Sets ROW_CODE; a read that fails says so in the row and in the report,
# and never stops the run, since the row still records what happened.
ROW_CODE=""
# new_files <commit> [-- <pathspec>...]: every file the tree holds that the
# commit does not, whether untracked, staged or committed since, in one order.
new_files() {
  local base="$1"; shift
  {
    git -C "$ROOT" --no-optional-locks ls-files --others --exclude-standard -z "$@" || return 1
    git -C "$ROOT" --no-optional-locks diff "$base" --no-renames --diff-filter=A --name-only -z "$@" || return 1
  } | LC_ALL=C sort -zu
}
# tree_fingerprint <commit> [<pathspec>...]: what the tree holds that the commit
# does not, over those paths or the whole tree. It names content alone: an edit
# reads the same before and after it is committed, and so does a new file.
tree_fingerprint() {
  local f base="$1"; shift
  local -a scope=()
  (( $# )) && scope=(-- "$@")
  {
    git -C "$ROOT" --no-optional-locks diff "$base" --binary --no-renames --diff-filter=a "${scope[@]}" || return 1
    new_files "$base" "${scope[@]}" || return 1
    while IFS= read -r -d '' f; do
      printf '%s\n' "$f"
      sha256sum < "${ROOT}/${f}" || return 1
    done < <(new_files "$base" "${scope[@]}")
  } | sha256sum | cut -c1-12
}
row_code() {
  local head changed fp mark=""
  local -a scope=()
  watched_paths "$1"
  if (( ${#WATCHED[@]} )); then scope=(-- "${WATCHED[@]}"); mark=" (what it runs)"; fi
  if head="$(git -C "$ROOT" --no-optional-locks rev-parse --verify -q HEAD 2>&1)" \
     && changed="$(git -C "$ROOT" --no-optional-locks status --porcelain "${scope[@]}" 2>&1)" \
     && fp="$(tree_fingerprint "$head" "${WATCHED[@]}" 2>&1)" && [[ "$fp" =~ ^[0-9a-f]{12}$ ]]; then
    ROW_CODE="at ${head}, $(grep -c . <<<"$changed" || [[ $? == 1 ]]) uncommitted, tree ${fp}${mark}"
  else
    ROW_CODE="commit unreadable"
    cr_warn "a log row could not record the commit it ran at, so that row names no code"
  fi
}

log_row() {
  local id="$1" started="$2" command="$3" result="$4" notes="${5:-}" finished row
  finished="$(now_utc)"
  FINISHED["$id"]="$finished"
  row_code "$command"
  # The Target column is the sitting's own target, which every lookup of a row
  # keys on. A step whose command names another environment (the staging
  # archive stage, the staging break-glass drill, run from the production list)
  # says so in its notes, so the row does not read as acting on this one.
  local cmd_target=""
  [[ " ${command} " =~ \ --target\ ([a-z]+)\  ]] && cmd_target="${BASH_REMATCH[1]}"
  [[ -n "$cmd_target" && "$cmd_target" != "$TARGET" ]] && notes="runs against ${cmd_target}${notes:+; ${notes}}"
  notes="${ROW_CODE}${notes:+; ${notes}}"
  row="| ${started} | ${finished} | ${TARGET} | ${id} | $(cell "$command") | ${result} | $(cell "$notes") |"
  echo "LOG: ${row}"
  # The row goes at the end of this pass's section, after its last table row,
  # so a section added after it (a later pass's records) stays where it is.
  # The new log is written whole beside the file the path resolves to and
  # renamed onto that file, so a run killed mid-write leaves the old log
  # intact rather than truncated, and a link to the log (into the private
  # checkout) survives because the link itself is never replaced.
  local at real
  at="$(awk -v sec="$SECTION" '
    $0 == sec { on = 1; at = NR; next }
    on && /^## / { on = 0 }
    on && /^\|/ { at = NR }
    END { print at + 0 }' "$LOG")"
  if (( at == 0 )); then
    printf '%s\n' "$row" >> "$LOG"
    return 0
  fi
  real="$(readlink -f -- "$LOG")"
  LOG_TMP="$(mktemp "$(dirname -- "$real")/.$(basename -- "$real").XXXXXX")"
  ROW="$row" awk -v at="$at" '{ print } NR == at { print ENVIRON["ROW"] }' "$LOG" > "$LOG_TMP"
  chmod --reference="$real" -- "$LOG_TMP"
  mv -f -- "$LOG_TMP" "$real"
  LOG_TMP=""
}

# The cutover log's cutover-day results the launch stage refuses to open the
# site without, as "<pass>:<step>|<how the row starts>|<value>": each filled in
# once the step that proves it is ok.
LAUNCH_RESULT_ROWS=(
  '5:p4-2a|Mail apply|applied'
  '5:p4-2a|`scripts/verify-mail-records.sh --stage mail-day` passes|pass'
  '5:p4-6a|Alarm subscriptions confirmed|pass'
  '5:p4-3|Outside tests|pass'
  '5:p4-3|`admin@` receive-and-reply test|pass'
  '5:p4-3|Certificate-address bounce test|pass'
  '5:p4-3|Test alarm|pass'
)
# record_launch_results <id>: fills in the rows that step proves, in the
# cutover-day section (4b). A row already reading its value is left as it is,
# and its notes always are. A row the log lacks is an error, not a stop: the
# launch stage refuses on it.
record_launch_results() {
  local entry row value
  [[ "$TARGET" == production ]] || return 0
  for entry in "${LAUNCH_RESULT_ROWS[@]}"; do
    [[ "${entry%%|*}" == "${PASS}:$1" ]] || continue
    row="${entry#*|}"; value="${row##*|}"; row="${row%|*}"
    write_result_row "$row" "$value" "${value} (sitting step $1)" 0 \
      && echo "LOG: ${row}: ${value}"
  done
}
# reset_launch_results: after the hold reverts the mail apply, every result
# this pass proved reads pending again, so the launch stage refuses until the
# mail apply and the tests that stand on it have passed once more.
reset_launch_results() {
  local entry row
  for entry in "${LAUNCH_RESULT_ROWS[@]}"; do
    [[ "${entry%%|*}" == "${PASS}:"* ]] || continue
    row="${entry#*|}"; row="${row%|*}"
    write_result_row "$row" "" "pending (the mail apply was reverted by the hold)" 1 \
      && echo "LOG: ${row}: pending"
  done
}
# write_result_row <row> <value> <said> <force>: writes <said> and the time into
# the cutover-day section's row starting <row>, unless it already reads <value>
# and <force> is 0. Its notes are always kept. A missing row is an error.
write_result_row() {
  local row="$1" value="$2" said="$3" force="$4" real rc=0
  real="$(readlink -f -- "$LOG")"
  LOG_TMP="$(mktemp "$(dirname -- "$real")/.$(basename -- "$real").XXXXXX")"
  WANT="$row" VALUE="$value" SAID="$said" FORCE="$force" AT="$(now_utc)" awk '
    index($0, "### 4b.") == 1 { inside = 1; print; next }
    inside && /^#/ { inside = 0 }
    inside && !found && /^[|]/ {
      n = split($0, cell, "|")
      r = cell[2]; gsub(/^[ \t]+|[ \t]+$/, "", r)
      if (index(r, ENVIRON["WANT"]) == 1 && n >= 5) {
        found = 1
        v = cell[3]; gsub(/^[ \t]+|[ \t]+$/, "", v)
        if (ENVIRON["FORCE"] == "1" || index(tolower(v), ENVIRON["VALUE"]) != 1) {
          line = "|" cell[2] "| " ENVIRON["SAID"] " | " ENVIRON["AT"] " "
          for (i = 5; i <= n; i++) line = line "|" cell[i]
          print line; next
        }
      }
    }
    { print }
    END { exit !found }' "$LOG" > "$LOG_TMP" || rc=$?
  if (( rc == 0 )); then
    chmod --reference="$real" -- "$LOG_TMP"
    mv -f -- "$LOG_TMP" "$real"
    LOG_TMP=""
    return 0
  fi
  rm -f -- "$LOG_TMP"
  LOG_TMP=""
  cr_error "the cutover log's cutover-day table has no row \"${row}\" to fill in, and launch refuses without it"
  return 1
}

# A new log a run was killed before renaming into place, removed on any exit.
LOG_TMP=""
rm_log_tmp() { [[ -z "$LOG_TMP" ]] || rm -f -- "$LOG_TMP"; }
cr_cleanup rm_log_tmp

# The last row of this pass's section for a step: started, finished, result,
# command, notes. A heavy step refused for the host's health, and a step
# stopped before its command started, never started, so neither row stands
# in front of an earlier ok row for the step; a step whose only rows are such
# refusals or stops still reads them.
log_last() {
  local id="$1"
  awk -v sec="${2:-$SECTION}" '$0 == sec { on = 1; next } /^## / { on = 0 } on' "$LOG" \
    | sed 's/\\|/\x01/g' \
    | awk -F'|' -v t="$TARGET" -v id="$1" '{ for (i = 1; i <= NF; i++) gsub(/^ +| +$/, "", $i) }
        $4 == t && $5 == id {
          if (($7 == "failed (health)" || $7 == "interrupted (not started)") && res ~ /^ok/) next
          res = $7; line = $2 "\t" $3 "\t" $7 "\t" $6 "\t" $8
        }
        END { if (line != "") print line }'
}

# row_lapsed <notes> <command> [<kind>]: sets LAPSE to why an ok row no longer
# proves its step, or to nothing when it still does. A row proves the code it
# ran, so it lapses when it names no commit, when its commit is not in this
# checkout, when what the step runs (WATCHED: its script, the halves and
# libraries traced from it, and the host configuration they refer to)
# changed since that commit, or when it ran on uncommitted changes the tree no
# longer holds. Content decides, never the commit it sits in: a row run on an
# uncommitted edit stands while the tree still holds that edit, and committing
# it changes nothing. A step whose command runs code the trace names no file for (an
# npm script) is judged on the whole tree, since what it ran cannot be told
# apart from the rest; a question ran no code, so it is not. Those changes are
# fingerprinted over the scope the row was written with: what it runs for a
# row marked "(what it runs)", the whole tree for an older row, so an older row
# is judged as it always was. A file added since counts as a change, whether
# committed or still untracked, since the deploy ships the working tree. Judged
# on the whole tree, a change only to files nothing deployed reads (NOT_DEPLOYED)
# lapses nothing.
LAPSE=""
# changed_since <commit> <pathspec>...: whether the tree differs from the commit
# over those paths, a new or untracked file included. A read that fails counts
# as a change, since it proves nothing unchanged.
changed_since() {
  local base="$1" added; shift
  git -C "$ROOT" --no-optional-locks diff --quiet "$base" -- "$@" || return 0
  added="$(new_files "$base" -- "$@" | tr '\0' '\n')" || return 0
  [[ -n "$added" ]]
}
row_lapsed() {
  local notes="$1" cmd="$2" kind="${3:-}" sha count fp scoped now_fp
  LAPSE=""
  if [[ ! "$notes" =~ ^at\ ([0-9a-f]{40}),\ ([0-9]+)\ uncommitted,\ tree\ ([0-9a-f]{12})( \(what it runs\))? ]]; then
    LAPSE='the row names no commit'
    return 0
  fi
  sha="${BASH_REMATCH[1]}"; count="${BASH_REMATCH[2]}"; fp="${BASH_REMATCH[3]}"; scoped="${BASH_REMATCH[4]}"
  if ! git -C "$ROOT" --no-optional-locks cat-file -e "${sha}^{commit}" 2>/dev/null; then
    LAPSE="its commit ${sha:0:8} is not in this checkout"
    return 0
  fi
  watched_paths "$cmd"
  if (( count > 0 )); then
    if [[ -n "$scoped" ]]; then now_fp="$(tree_fingerprint "$sha" "${WATCHED[@]}")" || now_fp=""
    else now_fp="$(tree_fingerprint "$sha")" || now_fp=""; fi
    [[ "$now_fp" == "$fp" ]] || LAPSE="it ran on ${count} uncommitted change(s) the tree no longer holds"
    return 0
  fi
  if (( ${#WATCHED[@]} )) && changed_since "$sha" "${WATCHED[@]}"; then
    LAPSE="what it runs changed since ${sha:0:8}"
    return 0
  fi
  if (( ! ${#WATCHED[@]} )) && [[ "$kind" != ask* ]] \
     && changed_since "$sha" . "${NOT_DEPLOYED[@]}"; then
    LAPSE="the tree changed since ${sha:0:8}, and what the step runs is not traced"
    return 0
  fi
}

# is_read_step <id>: whether the table makes <id> a read, which proves a state
# only at the moment it ran.
is_read_step() {
  local rec kind
  for rec in "${STEPS[@]}"; do
    [[ "${rec%%|*}" == "$1" ]] || continue
    kind="${rec#*|}"; kind="${kind%%|*}"
    [[ "$kind" == read* ]]
    return
  done
  return 1
}

# The steps <id> needs that have no ok row in this pass's section, space-separated.
# A read it needs counts only when this run took it: a marker or switch read by
# an earlier run says nothing about a production that may have gone live since.
# --status takes no reads, so it judges needs by the log alone.
# renewed_by <id>: prints the step whose newest row finished after <id>'s ok
# row started, making that row out of date (RENEWED_BY), or nothing. A renewing
# step that was skipped, refused for the host's health, or stopped before its
# command started changed nothing, so it renews nothing.
renewed_by() {
  local trigger theirs mine
  for trigger in ${RENEWED_BY[$1]:-}; do
    theirs="$(log_last "$trigger")"
    case "$(cut -f3 <<<"$theirs")" in ''|skipped*|'failed (health)'|'interrupted (not started)') continue ;; esac
    mine="$(log_last "$1")"
    if [[ "$(cut -f1 <<<"$mine")" < "$(cut -f2 <<<"$theirs")" ]]; then
      printf '%s' "$trigger"
      return 0
    fi
  done
}

unmet_needs() {
  local need row unmet=""
  for need in ${NEEDS[$1]:-}; do
    row="$(log_last "$need")"
    if [[ "$(cut -f3 <<<"$row")" != ok* ]] \
       || [[ -n "$(renewed_by "$need")" ]] \
       || { [[ "$MODE" != status ]] && is_read_step "$need" && [[ -z "${FINISHED[$need]:-}" ]]; }; then
      unmet+="${unmet:+ }${need}"
    fi
  done
  printf '%s' "$unmet"
}

# resume_from <id>: where a run stopped at <id> resumes. A step that stands on
# reads resumes at the earliest of them, so the resumed run takes them again
# rather than skipping the step for want of them. Called in a subshell, since
# index_of parses steps as it goes.
resume_from() {
  local from="$1" need at
  local -a todo=("$1")
  # The zero-logins read stands on the gate the stop turned off.
  [[ "$1" == p13n ]] && { printf '%s' p13m; return 0; }
  # The durability check's comparison (s05e) holds only against the digests
  # its save (s05b) took in the same run, so a stop at it resumes at that save.
  [[ "$1" == s05e ]] && { printf '%s' s05b; return 0; }
  # A read it stands on may stand on reads of its own, taken again as well.
  while (( ${#todo[@]} )); do
    at="${todo[0]}"; todo=("${todo[@]:1}")
    for need in ${NEEDS[$at]:-}; do
      is_read_step "$need" || continue
      todo+=("$need")
      (( $(index_of "$need") < $(index_of "$from") )) && from="$need"
    done
  done
  printf '%s' "$from"
}

# stop_resumes_at <index>: where a stop at that step tells the operator to
# resume. A later step of this run may stand on reads taken before the stop,
# which count only in the run that takes them: resumed past them, it would be
# skipped and the run would carry on to the acts after it. So the resume moves
# back to those reads, but only while every step in between is itself a read,
# since a change made once is not made again to resume. The go-live marker is the
# exception: its data checks come before the rollback snapshot, so every resume
# that can set it takes a fresh snapshot, as a stop at the marker itself does.
# Called in a subshell, as resume_from is.
stop_resumes_at() {
  local from start j k
  from="$(index_of "$(resume_from "${STEPS[$1]%%|*}")")"
  for (( j = $1 + 1; j <= LAST; j++ )); do
    in_run "$j" && [[ -n "${NEEDS[${STEPS[$j]%%|*}]:-}" ]] || continue
    start="$(index_of "$(resume_from "${STEPS[$j]%%|*}")")"
    if [[ "${STEPS[$j]%%|*}" != p4-10a ]]; then
      for (( k = start; k < from; k++ )); do
        is_read_step "${STEPS[$k]%%|*}" || continue 2
      done
    fi
    (( start < from )) && from="$start"
  done
  printf '%s' "${STEPS[$from]%%|*}"
}

# deferred_range <id>: the flags that take up a deferred read later: from the
# earliest read that it, or a step standing on it, must take in the same run, to
# the last step standing on it. Bounded, because the run has already carried on
# past the read, and running on again would repeat what it did there. Called in
# a subshell, as resume_from is.
deferred_range() {
  local from="$1" to="$1" held=" $1 " rec id need start
  for rec in "${STEPS[@]}"; do
    id="${rec%%|*}"
    for need in ${NEEDS[$id]:-}; do
      [[ "$held" == *" ${need} "* ]] || continue
      held+="${id} "; to="$id"
      start="$(resume_from "$id")"
      (( $(index_of "$start") < $(index_of "$from") )) && from="$start"
      break
    done
  done
  printf '%s' "--from-step ${from} --to-step ${to}"
}

# wait_due <finish epoch> <after= value>: sets WAIT_DUE, the epoch second a read
# that waits may run from, and WAIT_SAID, the wait in words.
WAIT_DUE=0; WAIT_SAID=""
wait_due() {
  local fin="$1" ref="${2%+*}" minutes="${2##*+}" base clock
  case "$ref" in
    *@*)
      clock="${ref#*@}"; ref="${ref%@*}"
      base="$(date -u -d "$(date -u -d "@${fin}" +%Y-%m-%d) ${clock} UTC" +%s)"
      (( base > fin )) || base=$(( base + 86400 ))
      WAIT_SAID="${minutes} minutes after the first ${clock}Z since ${ref}" ;;
    *^hour)
      ref="${ref%^hour}"; base=$(( fin / 3600 * 3600 ))
      WAIT_SAID="${minutes} minutes after the top of the hour ${ref} finished in" ;;
    *)
      base="$fin"; WAIT_SAID="${minutes} minutes after ${ref}" ;;
  esac
  WAIT_DUE=$(( base + minutes * 60 ))
}

# The UTC time a step started or finished, from this run or the log.
step_time() {
  local which="$1" id="$2" row
  if [[ "$which" == started && -n "${STARTED[$id]:-}" ]]; then printf '%s' "${STARTED[$id]}"; return 0; fi
  if [[ "$which" == finished && -n "${FINISHED[$id]:-}" ]]; then printf '%s' "${FINISHED[$id]}"; return 0; fi
  row="$(log_last "$id")"
  [[ -n "$row" && "$(cut -f3 <<<"$row")" == ok* ]] || return 1
  if [[ "$which" == started ]]; then cut -f1 <<<"$row"; else cut -f2 <<<"$row"; fi
}

# record_proves <proof> <spec>: a record step's check, made from the cutover
# log alone. The proof is "since=<id>", a step of this pass; the spec is
# "<pass>:<id> <id> ...", steps of that pass. It passes when every listed step
# reads ok, the first of them started after <id> finished, and the rest did
# not start before it, so the whole stretch ran after <id>. RECORD_SAID says
# what it found either way.
RECORD_SAID=""
record_proves() {
  local ref="${1#since=}" pass="${2%%:*}" ids="${2#*:}" sec when id row first="" first_at=""
  sec="$(section_of "$pass")"
  if ! when="$(step_time finished "$ref")"; then
    RECORD_SAID="${ref} has no ok row in this pass, so nothing can be shown to have run after it"
    return 1
  fi
  for id in $ids; do
    row="$(log_last "$id" "$sec")"
    if [[ -z "$row" || "$(cut -f3 <<<"$row")" != ok* ]]; then
      RECORD_SAID="pass ${pass}'s ${id} reads '$(cut -f3 <<<"$row")' rather than ok"
      [[ -z "$row" ]] && RECORD_SAID="pass ${pass}'s ${id} has never run"
      return 1
    fi
    if [[ -z "$first" ]]; then first="$id"; first_at="$(cut -f1 <<<"$row")"; fi
    if [[ ! "$(cut -f1 <<<"$row")" > "$when" ]]; then
      RECORD_SAID="pass ${pass}'s ${id} last passed at $(cut -f1 <<<"$row"), before ${ref} finished at ${when}"
      return 1
    fi
  done
  RECORD_SAID="pass ${pass}'s ${first} to ${id} all passed, starting ${first_at}, after ${ref} finished at ${when}"
}

# runs_lines <UTC time>: every sitting step that changed something (a once or
# idem step) and ran a command since that time, one per line as "<start>
# <finish> <id>", the form scripts/verify-alarm-mail.sh reads its windows in.
# These are the runs an alarm in that window can have come from. The alarms
# judged this way are account-wide, so a run of either environment, logged in
# any pass, can trip them, and every pass's steps are counted; step ids are
# unique across the passes. A read changes nothing, so it explains no alarm:
# counting its run would widen the windows enough to excuse an alarm nothing
# caused. A question's own rows, which ran nothing, are left out too.
runs_lines() {
  local rec kind acts=" " pass sections=""
  for rec in "${STAGING_STEPS[@]}" "${PRODUCTION_STEPS[@]}" "${PRODUCTION_PASS2_STEPS[@]}" \
             "${PRODUCTION_PASS3_STEPS[@]}" "${PRODUCTION_PASS4_STEPS[@]}" \
             "${PRODUCTION_PASS5_STEPS[@]}" "${PRODUCTION_PASS6_STEPS[@]}"; do
    kind="${rec#*|}"; kind="${kind%%|*}"
    [[ "$kind" == once* || "$kind" == idem* ]] && acts+="${rec%%|*} "
  done
  for pass in 1 2 3 4 5 6; do sections+="$(section_of "$pass")"$'\x02'; done
  awk -v secs="$sections" 'BEGIN { n = split(secs, s, "\x02"); for (i = 1; i <= n; i++) if (s[i] != "") want[s[i]] = 1 }
        /^## / { on = ($0 in want); next } on' "$LOG" \
    | sed 's/\\|/\x01/g' \
    | awk -F'|' -v from="$1" -v acts="$acts" '{ for (i = 1; i <= NF; i++) gsub(/^ +| +$/, "", $i) }
        $2 >= from && $6 != "-" && $6 != "" && index(acts, " " $5 " ") { print $2, $3, $5 }' \
    | sort
}

# resolve_ask <text>: sets ASK_TEXT to a question with its window filled in
# from the cutover log. {SINCE<id} is when step <id> started, in UTC. A
# window whose start is not recorded cannot be judged, so the question is not
# asked.
resolve_ask() {
  local text="$1" tok ref when
  local re='[{]SINCE<([a-z0-9-]+)[}]'
  while [[ "$text" =~ $re ]]; do
    tok="${BASH_REMATCH[0]}"; ref="${BASH_REMATCH[1]}"
    when="$(step_time started "$ref")" || { echo "no start time recorded for step ${ref}" >&2; return 1; }
    [[ "$when" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || { echo "step ${ref}'s start time '${when}' is not a UTC time" >&2; return 1; }
    text="${text//"$tok"/"$when"}"
  done
  ASK_TEXT="$text"
}

# ── Placeholders ─────────────────────────────────────────────────────────────
MIGRATION_FILE=""
resolve_word() {
  local word="$1" ref key when epoch_after line listing best modified k e
  case "$word" in
    '{MIGRATION}')
      if [[ -z "$MIGRATION_FILE" ]]; then
        local stamp; stamp="$(date -u +%Y%m%d%H%M%S)"
        MIGRATION_FILE="${SCRATCH}/sitting_durability_${stamp}.sql"
        # A real migration the host records, which leaves the schema as it
        # found it: a probe table left behind would make every later code-only
        # deploy see the deployed schema differ from schema.sql and refuse.
        # The drop declares itself, as the migrating deploy requires of any.
        printf 'CREATE TABLE sitting_durability_%s (id INTEGER PRIMARY KEY);\n-- CONTRACTION: the probe table this file just created; nothing reads it.\nDROP TABLE sitting_durability_%s;\n' "$stamp" "$stamp" > "$MIGRATION_FILE"
      fi
      printf '%s' "$MIGRATION_FILE" ;;
    '{PROBE_CLEANUP<'*'}')
      # Removes the probe table step <ref> created. The probe drops its own
      # table, so this is normally a no-op the host still records; it is what
      # clears a table a probe left behind, which a restore of a backup taken
      # after the probe also brings back.
      ref="${word#'{PROBE_CLEANUP<'}"; ref="${ref%'}'}"
      local stamp=""
      if [[ -n "$MIGRATION_FILE" ]]; then
        stamp="${MIGRATION_FILE##*sitting_durability_}"
      else
        line="$(log_last "$ref")"
        [[ -n "$line" && "$(cut -f3 <<<"$line")" == ok* ]] || { echo "step ${ref} has no ok row, so there is no probe table to remove" >&2; return 1; }
        stamp="$(cut -f4 <<<"$line")"; stamp="${stamp##*sitting_durability_}"
      fi
      stamp="${stamp%.sql}"
      [[ "$stamp" =~ ^[0-9]{14}$ ]] || { echo "step ${ref}'s probe migration name gives no timestamp ('${stamp}')" >&2; return 1; }
      key="${SCRATCH}/sitting_durability_cleanup_${stamp}.sql"
      printf -- '-- CONTRACTION: the probe table of an earlier step; nothing reads it.\nDROP TABLE IF EXISTS sitting_durability_%s;\n' "$stamp" > "$key"
      printf '%s' "$key" ;;
    '{SINCE<'*'}')
      ref="${word#'{SINCE<'}"; ref="${ref%'}'}"
      when="$(step_time started "$ref")" || { echo "no start time recorded for step ${ref}" >&2; return 1; }
      [[ "$when" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || { echo "step ${ref}'s start time '${when}' is not a UTC time" >&2; return 1; }
      printf '%s' "$when" ;;
    '{RUNS_FILE<'*'}')
      # The runs an alarm since step <ref> can have come from, as the windows
      # file the alarm read judges each change against. The step itself is
      # one of them.
      ref="${word#'{RUNS_FILE<'}"; ref="${ref%'}'}"
      when="$(step_time started "$ref")" || { echo "no start time recorded for step ${ref}" >&2; return 1; }
      [[ "$when" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || { echo "step ${ref}'s start time '${when}' is not a UTC time" >&2; return 1; }
      key="${SCRATCH}/runs_since_${ref}.txt"
      runs_lines "$when" > "$key"
      [[ -s "$key" ]] || { echo "no run since step ${ref} started is recorded, not even ${ref} itself" >&2; return 1; }
      printf '%s' "$key" ;;
    '{ROUTE53_NS}')
      # The zone's own nameservers, which the signing read asks directly, so
      # it judges the records Route 53 serves before any resolver caches them.
      if ! tf_output_read "${REPO_ROOT}/terraform/production" route53_name_servers --json; then
        echo "production's Route 53 nameservers (the route53_name_servers output) could not be read" >&2
        return 1
      fi
      key="$(jq -r 'if type == "array" then .[0] // "" else "" end' <<<"$TF_OUTPUT_VALUE" 2>/dev/null)" || key=""
      [[ "$key" =~ ^[a-z0-9.-]+\.[a-z]+$ ]] || { echo "the route53_name_servers output holds no nameserver ('${key}')" >&2; return 1; }
      printf '%s' "$key" ;;
    '{SNAPSHOT}')
      # The two snapshot buckets are not named alike: production's carries a
      # db- infix and staging's does not, as restore-db.sh reads them.
      local bucket
      case "$TARGET" in
        production) bucket="footbag-production-db-snapshots" ;;
        staging)    bucket="footbag-staging-snapshots" ;;
      esac
      listing="$("$AWS_BIN" s3api list-objects-v2 --bucket "$bucket" --prefix routine/ \
        --query 'Contents[].[LastModified,Key]' --output text 2>&1)" \
        || { echo "the routine backups could not be listed: ${listing##*$'\n'}" >&2; return 1; }
      key=""; best=0
      while IFS=$'\t' read -r modified k; do
        [[ "$k" =~ ^routine/[0-9]{4}/[0-9]{2}/[0-9]{2}/footbag-[A-Za-z0-9._:-]+\.db\.gz$ ]] || continue
        e="$(date -u -d "$modified" +%s 2>/dev/null)" || continue
        (( e > best )) && { best="$e"; key="$k"; }
      done <<<"$listing"
      [[ -n "$key" ]] || { echo "no routine backup was found in ${bucket}" >&2; return 1; }
      printf '%s' "$key" ;;
    '{EVIDENCE_DIR}')
      # The export holds request logs and member data, so it goes in the private
      # checkout, where this folder is gitignored. The export refuses a folder
      # that exists, so each run gets a new one, named for when it was made.
      [[ -d "${ROOT}/footbag_private_repo" ]] || { echo "the private operations checkout, where exported evidence is kept, is not linked here" >&2; return 1; }
      key="${ROOT}/footbag_private_repo/readiness-evidence/${TARGET}-$(date -u +%Y%m%dT%H%M%SZ)"
      [[ ! -e "$key" ]] || { echo "the evidence folder ${key} already exists" >&2; return 1; }
      printf '%s' "$key" ;;
    '{'*) echo "unknown placeholder ${word}" >&2; return 1 ;;
    *) printf '%s' "$word" ;;
  esac
}

# Fills CMD_WORDS from a command string, placeholders resolved word by word.
CMD_WORDS=()
resolve_command() {
  local raw w v
  read -r -a raw <<<"$1"
  CMD_WORDS=()
  for w in "${raw[@]}"; do
    v="$(resolve_word "$w")" || return 1
    CMD_WORDS+=("$v")
  done
}

# ── Running a child ──────────────────────────────────────────────────────────
# Staging's password, for a production run's steps that act on staging: from
# the file staging's alias selects, refused when it is missing or readable by
# others. Called in a subshell, so the choice of production's own file stands.
staging_password() {
  local pass=""
  require_operator_credential footbag-staging staging || return 1
  IFS= read -r pass < "$OPERATOR_CREDENTIAL_FILE" || [[ -n "$pass" ]] || return 1
  printf '%s' "$pass"
}

# run_child <stdin> <report> <stdout-file or ""> <words...>
# Runs the command from the tree root, its closing report into <report>.
run_child() {
  local stdin="$1" report="$2" out="$3" exe
  shift 3
  local -a cmd=("$@")
  case "${cmd[0]}" in
    npm) cmd=("$NPM_BIN" "${cmd[@]:1}") ;;
    *.sh) cmd=(bash "${ROOT}/${cmd[0]}" "${cmd[@]:1}") ;;
  esac
  local rc=0 pass=""
  case "$stdin" in
    cred) pass="$SUDO_PASS" ;;
    scred) pass="$(staging_password)" || return 1 ;;
  esac
  # Production's own password carries the handoff marker, on this one call, so
  # the child takes it rather than asking at the terminal again. Staging's, in a
  # staging run or a production run's scred step, is read as a credential line,
  # as it always has been, and carries none.
  local -a handoff=()
  [[ "$stdin" == cred && "$TARGET" == production ]] && handoff=(env FOOTBAG_HOST_PASSWORD_HANDOFF=1)
  if [[ "$stdin" == cred || "$stdin" == scred ]]; then
    if [[ -n "$out" ]]; then
      (cd "$ROOT" && FOOTBAG_CR_REPORT_TO="$report" "${handoff[@]+"${handoff[@]}"}" "${cmd[@]}") \
        < <(printf '%s\n' "$pass") >"$out" || rc=$?
    else
      (cd "$ROOT" && FOOTBAG_CR_REPORT_TO="$report" "${handoff[@]+"${handoff[@]}"}" "${cmd[@]}") \
        < <(printf '%s\n' "$pass") || rc=$?
    fi
  else
    if [[ -n "$out" ]]; then
      (cd "$ROOT" && FOOTBAG_CR_REPORT_TO="$report" "${cmd[@]}") </dev/tty >"$out" || rc=$?
    else
      (cd "$ROOT" && FOOTBAG_CR_REPORT_TO="$report" "${cmd[@]}") </dev/tty || rc=$?
    fi
  fi
  [[ -n "$out" ]] && cat -- "$out"
  return "$rc"
}

new_report() { mktemp "${SCRATCH}/report.XXXXXX"; }

# A child's problems into this run's report; with "warn", its errors as warnings.
hand_on() {
  local report="$1" how="${2:-}"
  [[ -s "$report" ]] || return 0
  if [[ "$how" == warn ]]; then
    sed $'s/^ERROR\t/WARN\t/' "$report" >> "$FOOTBAG_CR_REPORT_TO"
  else
    cat "$report" >> "$FOOTBAG_CR_REPORT_TO"
  fi
}

first_error() { grep -m1 $'^ERROR\t' "$1" | cut -f2- || [[ $? == 1 ]]; }

# proof_passes <proof>: runs a <stdin>:<codes>=<cmd> proof. What it printed and
# reported is kept in PROOF_OUT and PROOF_REPORT, so a caller that stops on a
# failed proof can say what failed.
PROOF_SAID=""
PROOF_OUT="${SCRATCH}/proof.out"
PROOF_REPORT="${SCRATCH}/proof.report"
proof_passes() {
  local proof="$1" stdin codes cmd rc=0
  stdin="${proof%%:*}"; codes="${proof#*:}"; codes="${codes%%=*}"; cmd="${proof#*=}"
  PROOF_SAID="$cmd"
  if [[ "$stdin" == cred ]] && (( ! HAVE_CRED )); then return 2; fi
  # The step's own words are kept, so a read made between preparing a step and
  # running it cannot replace them.
  local -a step_words=("${CMD_WORDS[@]+"${CMD_WORDS[@]}"}")
  : > "$PROOF_OUT"
  : > "$PROOF_REPORT"
  resolve_command "$cmd" || { CMD_WORDS=("${step_words[@]+"${step_words[@]}"}"); return 1; }
  run_child "$stdin" "$PROOF_REPORT" "" "${CMD_WORDS[@]}" >"$PROOF_OUT" 2>&1 || rc=$?
  CMD_WORDS=("${step_words[@]+"${step_words[@]}"}")
  [[ ",${codes}," == *",${rc},"* ]]
}

# step_proves <proof>: the proof of a step that just ran. A host just rebuilt or
# rebooted can read unfinished for a few minutes (its next backup not landed
# yet), so a proof that fails is read again, a poll apart, before it counts.
PROOF_TRIES=10
step_proves() {
  local try
  for (( try = 1; ; try++ )); do
    proof_passes "$1" && return 0
    (( try < PROOF_TRIES )) || return 1
    echo "${S_ID} finished, but ${PROOF_SAID} does not prove it done yet (read ${try} of ${PROOF_TRIES}); reading it again in ${POLL_SECS} seconds."
    sleep "$POLL_SECS"
  done
}

ask_yes() {
  local answer=""
  tty_discard_pending
  printf '%s (yes/no; anything but yes stops the run here): ' "$1" > /dev/tty
  read -r answer < /dev/tty || answer=""
  [[ "$answer" == yes ]] && return 0
  # Says what was read, quoted, so a line pasted or typed before the question
  # appeared shows as itself: a decline the operator never typed is otherwise
  # indistinguishable from a no.
  printf 'Read %q, which is not yes.\n' "${answer:0:60}" > /dev/tty
  return 1
}

is_proof_command() { [[ "$1" =~ ^(cred|tty):[0-9,]+= ]]; }

# Whether this environment's alarm-mail subscriptions are all confirmed, read
# once per run: the steps that need alarm mail wait on it, and confirming the
# subscriptions is done outside this pass.
MAIL_STATE=""
mail_confirmed() {
  if [[ -z "$MAIL_STATE" ]]; then
    MAIL_STATE=pending
    # 0: every subscription confirmed; 4: confirmed, some by clicking the
    # email link, which receives alarm mail all the same.
    proof_passes "tty:0,4=scripts/reconfirm-alarm-subscriptions.sh --target ${TARGET} --status" && MAIL_STATE=confirmed
  fi
  [[ "$MAIL_STATE" == confirmed ]]
}

# ── --lapsed-since: does the pass's record still prove this tree? ──────────
# A change made after certification is proved by re-running exactly the steps
# it made stale, so the record proves the tree when every step's last row reads
# ok and has not lapsed (row_lapsed). A path changed since <rev> that no step
# of the pass traces, that the full-data load does not read, and that is not
# documentation is a change nothing in the record could have proved, so it
# fails the check too: an untraced input fails closed. A question's answer and
# a record step's check stand as --status reads them.
if [[ "$MODE" == lapsed ]]; then
  git -C "$ROOT" --no-optional-locks rev-parse --verify -q "${SINCE_REV}^{commit}" >/dev/null \
    || cr_die "'${SINCE_REV}' names no commit of ${ROOT}, so nothing can be measured from it"
  not_proved=0
  accounted=()
  for (( i = FIRST; i <= LAST; i++ )); do
    in_run "$i" || continue
    parse_step "${STEPS[$i]}"
    watched_paths "$S_CMD"
    accounted+=("${WATCHED[@]}")
    # A step that runs code the trace names no file for (the full test gate,
    # an npm suite) is judged on the whole tree, so it reads every path.
    if (( ! ${#WATCHED[@]} )) && [[ "$S_KIND" != ask* && "$S_KIND" != record && "$S_KIND" != blocked ]]; then
      accounted+=(.)
    fi
    state=""
    if [[ "$S_KIND" == blocked ]]; then
      state="BLOCKED: ${S_CMD}"
    elif [[ "$S_KIND" == record ]]; then
      record_proves "$S_PROOF" "$S_CMD" || state="NOT DONE (${RECORD_SAID})"
    else
      row="$(log_last "$S_ID")"
      r_result="$(cut -f3 <<<"$row")"
      if [[ -z "$row" ]]; then
        state="NOT RUN"
      elif [[ "$r_result" != ok* ]]; then
        state="NOT OK (its last row reads: ${r_result})"
      elif renewer="$(renewed_by "$S_ID")" && [[ -n "$renewer" ]]; then
        state="OWED AGAIN (${renewer} ran again after it): run it again"
      elif row_lapsed "$(cut -f5 <<<"$row")" "$(cut -f4 <<<"$row")" "$S_KIND" && [[ -n "$LAPSE" ]]; then
        state="LAPSED (${LAPSE}): run it again"
      fi
    fi
    if [[ -n "$state" ]]; then
      cr_error "pass ${PASS} step ${S_ID}: ${state}"
      not_proved=$(( not_proved + 1 ))
    fi
  done
  # The full-data load proves what it reads with its own data-quality checks.
  watched_paths "deploy_to_aws.sh --target production --all-data"
  accounted+=("${WATCHED[@]}")
  changed_paths() {
    { git -C "$ROOT" --no-optional-locks diff --name-only --no-renames "$SINCE_REV" -- "$@" \
        && git -C "$ROOT" --no-optional-locks ls-files --others --exclude-standard -- "$@"; } | LC_ALL=C sort -u
  }
  all_changed="$(changed_paths . "${NOT_DEPLOYED[@]}")" \
    || cr_die "what changed since ${SINCE_REV} could not be read"
  traced="$(changed_paths "${accounted[@]}")" \
    || cr_die "what changed since ${SINCE_REV} could not be read"
  unaccounted="$(LC_ALL=C comm -23 <(printf '%s\n' "$all_changed") <(printf '%s\n' "$traced") | sed '/^$/d')"
  if [[ -n "$unaccounted" ]]; then
    while IFS= read -r p; do
      cr_error "${p} changed since ${SINCE_REV}, and no step of pass ${PASS} reads it, so no recorded step proves it; run the pass again on this tree"
    done <<<"$unaccounted"
  fi
  if (( not_proved == 0 )) && [[ -z "$unaccounted" ]]; then
    cr_proved "pass ${PASS}'s record proves this tree: every step ok and current, and every change since ${SINCE_REV} traced"
  fi
  cr_finish
fi

# ── --changed: the group's steps still to do ────────────────────────────────
# A step is taken up when it has no ok row in this pass's section, or its ok
# row has lapsed (row_lapsed), a change to its code since counting on staging
# too, since running again what changed is the point. A step that runs no
# traced code (a question, an npm leg) has no code to have changed, so its ok
# row stands. A step taken up that resumes at an earlier one (resume_from)
# brings the group's steps from there with it, so a comparison runs beside the
# save it compares against.
if (( CHANGED )); then
  declare -A TAKE=()
  for i in "${!IN_RUN[@]}"; do
    parse_step "${STEPS[$i]}"
    row="$(log_last "$S_ID")"
    if [[ "$(cut -f3 <<<"$row")" != ok* ]]; then TAKE[$i]=1; continue; fi
    watched_paths "$(cut -f4 <<<"$row")"
    (( ${#WATCHED[@]} )) || continue
    row_lapsed "$(cut -f5 <<<"$row")" "$(cut -f4 <<<"$row")"
    [[ -z "$LAPSE" ]] || TAKE[$i]=1
  done
  for i in "${!TAKE[@]}"; do
    parse_step "${STEPS[$i]}"
    from="$(index_of "$(resume_from "$S_ID")")"
    for (( j = from; j < i; j++ )); do in_run "$j" && TAKE[$j]=1; done
  done
  IN_RUN=()
  for i in "${!TAKE[@]}"; do IN_RUN[$i]=1; done
fi

# ── Status: proofs and the log, nothing run that changes anything ───────────
if [[ "$MODE" == status ]]; then
  pending=0
  for (( i = FIRST; i <= LAST; i++ )); do
    in_run "$i" || continue
    parse_step "${STEPS[$i]}"
    row="$(log_last "$S_ID")"
    r_start="$(cut -f1 <<<"$row")"; r_result="$(cut -f3 <<<"$row")"
    state=""
    unmet="$(unmet_needs "$S_ID")"
    # A step with a proof of its own is judged by it first: the fresh
    # instance's bootstrap is finished when the shared bootstrap check proves
    # it, whatever the log holds for the rebuild it stands on.
    if [[ "$S_KIND" == blocked ]]; then
      state="BLOCKED: ${S_CMD}"; pending=1
    elif [[ "$S_KIND" == record ]]; then
      if record_proves "$S_PROOF" "$S_CMD"; then state="DONE (${RECORD_SAID})"
      else state="NOT DONE (${RECORD_SAID})"; pending=1; fi
    elif is_proof_command "$S_PROOF"; then
      rc=0; proof_passes "$S_PROOF" || rc=$?
      case "$rc" in
        0) state="DONE (proved by ${PROOF_SAID})" ;;
        2) state="UNKNOWN (its proof needs the credential on stdin)"; pending=1 ;;
        *) if [[ -n "$unmet" ]]; then state="SKIPPED (needs ${unmet})"
           else state="NOT DONE (${PROOF_SAID} does not prove it)"; fi
           pending=1 ;;
      esac
    elif [[ -n "$unmet" ]]; then
      state="SKIPPED (needs ${unmet})"; pending=1
    elif (( S_MAIL )) && [[ "$r_result" != ok* ]]; then
      if mail_confirmed; then state="NOT RUN (alarm mail is confirmed now: run it with --from-step ${S_ID})"
      else state="DEFERRED (alarm mail not confirmed)"; fi
      pending=1
    elif [[ -z "$row" ]]; then
      state="NOT RUN"; pending=1
    elif [[ "$r_result" == ok* ]] && renewer="$(renewed_by "$S_ID")" && [[ -n "$renewer" ]]; then
      state="OWED AGAIN (${renewer} ran again after it): recorded ok at ${r_start}, run it again"; pending=1
    elif [[ "$r_result" == ok* ]] && row_lapsed "$(cut -f5 <<<"$row")" "$(cut -f4 <<<"$row")" "$S_KIND" && [[ -n "$LAPSE" ]]; then
      # The staging pass is not run again: a staging row whose code has
      # changed since, or that ran beside uncommitted changes since gone,
      # still stands as the record of that pass, and says which. A row naming
      # no commit, or a commit this checkout lacks, names no known code, so it
      # does not.
      if [[ "$TARGET" == staging && "$LAPSE" == "what it runs changed since "* ]]; then
        state="RECORDED ok at ${r_start}; code changed since ${LAPSE##* }"
      elif [[ "$TARGET" == staging && "$LAPSE" == "the tree changed since "* ]]; then
        state="RECORDED ok at ${r_start}; ${LAPSE%%,*}"
      elif [[ "$TARGET" == staging && "$LAPSE" == "it ran on "* ]]; then
        state="RECORDED ok at ${r_start}; ${LAPSE}"
      else
        state="LAPSED (${LAPSE}): recorded ok at ${r_start}, run it again"; pending=1
      fi
    elif [[ "$r_result" == "deferred (not due until "* ]]; then
      state="DEFERRED (${r_result#deferred (}: run it with --from-step ${S_ID} once due"; pending=1
    elif [[ "$r_result" == "$NOT_YET_RESULT" ]]; then
      state="DEFERRED (its outcome could not be proved yet at ${r_start}): run it again"; pending=1
    elif [[ "$r_result" == ok* ]]; then
      if [[ "$S_KIND" == ask ]]; then state="ATTESTED at ${r_start} (log only)"
      elif [[ "$S_PROOF" == rerun || "$S_PROOF" == defer=* ]]; then state="RE-RUN PROVES; recorded ok at ${r_start}"
      else state="RECORDED ok at ${r_start} (log only)"; fi
    else
      state="${r_result^^} at ${r_start}"; pending=1
    fi
    printf '  %-5s %s\n' "$S_ID" "$state"
  done
  if (( pending )); then
    cr_unproved "every ${TARGET} step done"
    cr_finish_with 3 PENDING
  fi
  cr_proved "every ${TARGET} step done or recorded"
  cr_finish
fi

# ── The run ──────────────────────────────────────────────────────────────────
ensure_section
if [[ "${TARGET}:${PASS}" == production:1 ]]; then
  echo "Before this pass: read PRODUCTION_READINESS_RUNBOOK.md (private GitHub repo), its opening and section 1, Reads: what this pass changes on production, what to have ready, and what to look for in each read. p07h to p07n run those reads later in this pass."
fi

# CURRENT_RAN is set only once the step's own command (or its fallback) has
# been started. A stop before that, in a wait, a question, the health read or
# the command's preparation, changed nothing the step owns, so its row says
# so and does not stand in front of an earlier ok row (log_last).
CURRENT=""; CURRENT_START=""; CURRENT_CMD=""; CURRENT_RAN=0
on_interrupt() {
  case "$(cr_exit_status)" in 130|143|129) ;; *) return 0 ;; esac
  [[ -n "$CURRENT" ]] || return 0
  if (( CURRENT_RAN )); then
    log_row "$CURRENT" "$CURRENT_START" "$CURRENT_CMD" interrupted
  else
    log_row "$CURRENT" "$CURRENT_START" "$CURRENT_CMD" "interrupted (not started)"
  fi
}
# An interrupted run names the gate-off command rather than asking: the
# operator has just stopped the run, and a question in its cleanup would be
# answered by whatever is typed next.
gate_on_interrupt() {
  case "$(cr_exit_status)" in 130|143|129) offer_gate_off --no-ask; offer_owed_steps --no-ask ;; esac
  return 0
}
# Cleanups run newest first: the interrupted step's row, then the mute lifted,
# then the zero-logins gate and any other owed step named, then
# the run lock released.
cr_cleanup gate_on_interrupt
cr_cleanup unmute_if_muted
cr_cleanup on_interrupt

not_run_after() {
  local from="$1" j ids=()
  for (( j = from; j <= LAST; j++ )); do in_run "$j" || continue; parse_step "${STEPS[$j]}"; ids+=("$S_ID"); done
  printf '%s' "${ids[*]}"
}

stop_at() {
  local i="$1" word="$2" why="$3" rest
  parse_step "${STEPS[$i]}"
  rest="$(not_run_after $(( i + 1 )))"
  cr_error "step ${S_ID} ${why}"
  [[ -n "$rest" ]] && cr_unproved "not run: ${rest}"
  unmute_if_muted
  parse_step "${STEPS[$i]}"
  # The offers read other steps, so this step is parsed again after them.
  local stopped="$S_ID"
  offer_gate_off
  offer_owed_steps "$stopped"
  offer_hold "$stopped"
  parse_step "${STEPS[$i]}"
  echo "" >&2
  if (( HELD )); then
    echo "Stopped at ${S_ID} and held. Once the fault is fixed, move mail forward again with:" >&2
    resume_line p4-2 >&2
  else
    echo "Stopped at ${S_ID}. Resume with:" >&2
    resume_line "$(stop_resumes_at "$i")" >&2
  fi
  SITTING_VERDICT="${word} AT ${S_ID}"
  CURRENT=""
  cr_finish_with 1 "${word} AT ${S_ID}"
}

# offer_gate_off: on production, when the log shows p13m turned the zero-logins
# gate on and no p13o has turned it off since, the stop offers to run p13o. The
# gate arms an alarm that exists only for the fire test, so a run that stops
# between the two would otherwise leave it on. The stopped step keeps its own
# failure: turning the gate off proves nothing about the alarm.
offer_gate_off() {
  [[ "$TARGET" == production ]] || return 0
  local ask=1 on off on_done off_done k gate_cmd="" report rc=0
  [[ "${1:-}" == --no-ask ]] && ask=0
  on="$(log_last p13m)"
  [[ "$(cut -f3 <<<"$on")" == ok* ]] || return 0
  on_done="$(cut -f2 <<<"$on")"
  off="$(log_last p13o)"
  if [[ -n "$off" && "$(cut -f3 <<<"$off")" == ok* ]]; then
    off_done="$(cut -f2 <<<"$off")"
    [[ "$off_done" < "$on_done" ]] || return 0
  fi
  for k in "${!STEPS[@]}"; do
    parse_step "${STEPS[$k]}"
    [[ "$S_ID" == p13o ]] && { gate_cmd="$S_CMD"; break; }
  done
  [[ -n "$gate_cmd" ]] || return 0
  echo "" >&2
  echo "The zero-logins gate is still on: p13m turned it on and p13o has not turned it off." >&2
  # On a stop the gate-off runs with no question first: it asks for its own
  # APPLY. An interrupt only names it, because a prompt in the cleanup would be
  # answered by whatever is typed next.
  if (( ask )); then
    echo "Turning it off now with ${gate_cmd}, which asks for its own APPLY." >&2
    resolve_command "$gate_cmd" || { cr_error "the gate-off command could not be prepared; run it by hand: ${gate_cmd}"; return 0; }
    report="$(new_report)"
    run_child tty "$report" "" "${CMD_WORDS[@]}" || rc=$?
    hand_on "$report"
    rm -f -- "$report"
    if (( rc == 0 )); then
      log_row p13o "$(now_utc)" "$gate_cmd" ok "offered by the stop"
    else
      cr_error "the zero-logins gate is still on: ${gate_cmd} exited ${rc}"
    fi
  else
    cr_error "the zero-logins gate is still on; turn it off with ${gate_cmd}"
  fi
}

# offer_owed <opening step> <closing step> <what is owed> [<stopped step>|--no-ask]:
# when the log shows the opening step began and no ok closing step has followed
# it, runs the closing step, which asks for its own APPLY. An opening step that
# failed may still have made its change, so it counts. A closing step that
# itself just failed or was declined is named, not asked again, and an interrupt
# only names it, for the reason the gate-off gives.
offer_owed() {
  local opening="$1" closing="$2" owed="$3" at="${4:-}"
  local opened closed k found=0 stdin cmd report started rc=0
  opened="$(log_last "$opening")"
  # A step skipped or stopped before its command started changed nothing.
  case "$(cut -f3 <<<"$opened")" in ''|skipped*|'interrupted (not started)') return 0 ;; esac
  closed="$(log_last "$closing")"
  if [[ "$(cut -f3 <<<"$closed")" == ok* && ! "$(cut -f2 <<<"$closed")" < "$(cut -f2 <<<"$opened")" ]]; then return 0; fi
  for k in "${STEPS[@]}" "${OFFER_STEPS[@]}"; do
    parse_step "$k"
    [[ "$S_ID" == "$closing" ]] && { found=1; break; }
  done
  (( found )) || return 0
  stdin="$S_STDIN"; cmd="$S_CMD"
  if [[ "$at" == --no-ask || "$at" == "$closing" ]]; then
    # Production's password is typed, never redirected, so its command names no file.
    local redirect="< <credential file> "
    [[ "$TARGET" == production ]] && redirect=""
    cr_error "${owed}; put it right now with ${redirect}bash ${cmd}"
    return 0
  fi
  echo "" >&2
  echo "${owed}. Putting it right now with ${cmd}, which asks for its own APPLY." >&2
  resolve_command "$cmd" || { cr_error "${owed}, and its command could not be prepared; run it by hand: ${cmd}"; return 0; }
  report="$(new_report)"
  started="$(now_utc)"
  run_child "$stdin" "$report" "" "${CMD_WORDS[@]}" || rc=$?
  hand_on "$report"
  rm -f -- "$report"
  if (( rc == 0 )); then
    log_row "$closing" "$started" "$cmd" ok "offered by the stop"
  else
    cr_error "${owed}: ${cmd} exited ${rc}"
  fi
}

# offer_owed_steps [<stopped step>|--no-ask]: in pass 2, a launch dress
# rehearsal that began is returned to the window state, its values and then the
# deploy that puts preview back on the host, because a host left on www builds
# every link and mail against a name that still reaches the legacy site. In
# pass 4, payments are paused after the final load, which resets the pause
# while the stub checkout still grants a tier without payment.
offer_owed_steps() {
  case "${TARGET}:${PASS}" in
    production:2)
      offer_owed p2-9b p2-9e "production is still in the launch dress rehearsal" "$@"
      offer_owed p2-9e p2-9f "the host is still given the rehearsal's www base address" "$@"
      ;;
    production:4) offer_owed p4-8a p4-8b "payments are not paused after the final load" "$@" ;;
  esac
}

# offer_hold <stopped step>: pass 5 stopped after the mail apply began and
# before the mail results were a yes, so mail may be broken while the notice is
# up. The go-live plan's two answers are fixing forward on Google, or the hold:
# outbound mail paused (p5-h1), then the mail apply reverted (p5-h2), which
# restores the legacy host's mail while the mirror is still on. The operator
# chooses; a yes runs both, each asking for its own APPLY, and marks every mail
# result pending again. Not offered twice for one mail apply.
HELD=0
HOLD_STOPS=" p4-2a p2-3d1 p4-4 p4-6 p4-6a p4-6b p4-6c p4-3 "
offer_hold() {
  local at="$1" applied held k report started rc
  [[ "${TARGET}:${PASS}" == production:5 && "$HOLD_STOPS" == *" ${at} "* ]] || return 0
  applied="$(log_last p4-2a)"
  case "$(cut -f3 <<<"$applied")" in ''|skipped*|'interrupted (not started)') return 0 ;; esac
  held="$(log_last p5-h2)"
  if [[ "$(cut -f3 <<<"$held")" == ok* && ! "$(cut -f2 <<<"$held")" < "$(cut -f2 <<<"$applied")" ]]; then
    HELD=1
    return 0
  fi
  echo "" >&2
  echo "The mail apply has run and the mail results are not a yes. Either fix forward on" >&2
  echo "Google and resume, or hold: pause outbound mail, then revert footbag.org's mail" >&2
  echo "to the legacy host, with the notice still up." >&2
  ask_yes "Hold: pause outbound mail and revert footbag.org's mail to the legacy host?" || return 0
  for k in "${PRODUCTION_PASS5_HOLD_STEPS[@]:0:2}"; do
    parse_step "$k"
    if ! resolve_command "$S_CMD"; then
      cr_error "the hold could not prepare ${S_ID}; run it by hand: bash ${S_CMD}"
      return 0
    fi
    report="$(new_report)"
    started="$(now_utc)"
    rc=0
    run_child "$S_STDIN" "$report" "" "${CMD_WORDS[@]}" || rc=$?
    hand_on "$report"
    rm -f -- "$report"
    if (( rc != 0 )); then
      log_row "$S_ID" "$started" "$S_CMD" failed "the hold, offered by the stop at ${at}: exit ${rc}"
      cr_error "the hold stopped at ${S_ID}: ${S_CMD} exited ${rc}"
      return 0
    fi
    log_row "$S_ID" "$started" "$S_CMD" ok "the hold, offered by the stop at ${at}"
  done
  reset_launch_results
  HELD=1
  cr_proved "held: outbound mail paused and footbag.org's mail reverted to the legacy host, the mail results pending again"
}

declare -A DIGESTS=()

for (( i = FIRST; i <= LAST; i++ )); do
  in_run "$i" || continue
  parse_step "${STEPS[$i]}"
  echo ""
  echo "== ${S_ID} (${S_KIND}) =="
  started="$(now_utc)"
  CURRENT="$S_ID"; CURRENT_START="$started"; CURRENT_CMD="$S_CMD"; CURRENT_RAN=0

  unmet="$(unmet_needs "$S_ID")"
  if [[ -n "$unmet" ]]; then
    log_row "$S_ID" "$started" "-" "skipped (needs ${unmet})" "$S_CMD"
    SKIPPED+=("$S_ID")
    cr_unproved "skipped, because ${unmet} has not been done: ${S_ID}"
    echo "Skipped: ${S_ID} stands on ${unmet}, which has not been done."
    CURRENT=""
    continue
  fi

  if (( S_MAIL )) && ! mail_confirmed; then
    log_row "$S_ID" "$started" "$S_CMD" "deferred (alarm mail not confirmed)"
    DEFERRED+=("$S_ID")
    cr_unproved "deferred until alarm mail is confirmed: ${S_ID}"
    echo "Deferred: ${S_ID} needs a confirmed alarm-mail subscription; run it with --from-step once confirmed."
    CURRENT=""
    continue
  fi
  # Only now: a step skipped or deferred above never ran, so nothing after it
  # may be judged from a start it did not make.
  STARTED["$S_ID"]="$started"

  case "$S_KIND" in
    blocked)
      # Recorded and passed over: the steps after it that stand on nothing it
      # does still run, and the run ends pending, so the pass cannot read as
      # done while this is outstanding.
      log_row "$S_ID" "$started" "-" blocked "$S_CMD"
      BLOCKED+=("$S_ID")
      cr_unproved "blocked: ${S_ID}: ${S_CMD}"
      echo "Blocked: ${S_CMD}" >&2
      CURRENT=""
      continue
      ;;
    ask)
      # A question whose answer a read can already prove is not asked.
      if is_proof_command "$S_PROOF" && proof_passes "$S_PROOF"; then
        log_row "$S_ID" "$started" "$PROOF_SAID" ok "not asked: proved by ${PROOF_SAID}"
        cr_proved "${S_ID}: proved by ${PROOF_SAID}, so not asked"
        continue
      fi
      if ! resolve_ask "$S_CMD" 2>"${SCRATCH}/resolve.err"; then
        msg="$(tail -n 1 "${SCRATCH}/resolve.err")"
        log_row "$S_ID" "$started" "-" failed "$msg"
        stop_at "$i" STOPPED "could not be asked: ${msg}"
      fi
      if ask_yes "$ASK_TEXT"; then
        log_row "$S_ID" "$started" "-" ok "answered yes: ${S_CMD}"
        record_launch_results "$S_ID"
        cr_proved "${S_ID}: answered yes: ${S_CMD}"
      else
        log_row "$S_ID" "$started" "-" declined "not answered yes: ${S_CMD}"
        stop_at "$i" STOPPED "was declined: ${S_CMD}"
      fi
      continue
      ;;
    record)
      # Proved from the cutover log alone; nothing is run or asked.
      if record_proves "$S_PROOF" "$S_CMD"; then
        log_row "$S_ID" "$started" "-" ok "proved by the log: ${RECORD_SAID}"
        cr_proved "${S_ID}: ${RECORD_SAID}"
      else
        log_row "$S_ID" "$started" "-" failed "$RECORD_SAID"
        stop_at "$i" STOPPED "is not proved by the log: ${RECORD_SAID}. Run pass ${S_CMD%%:*}'s steps again until they read ok, then resume with --from-step ${S_ID}"
      fi
      continue
      ;;
  esac

  if [[ "$S_KIND" == read && -n "$S_AFTER" ]]; then
    ref="${S_AFTER%%[@^+]*}"
    if when="$(step_time finished "$ref")"; then
      wait_due "$(date -u -d "$when" +%s)" "$S_AFTER"
      not_before="$WAIT_DUE"
      # More than an hour off, the step is not waited for at the terminal: it
      # is recorded as deferred, as a step awaiting alarm mail is, and the run
      # carries on and ends pending.
      if (( not_before - $(date -u +%s) > 3600 )); then
        due="$(date -u -d "@${not_before}" '+%H:%M:%SZ %Y-%m-%d')"
        log_row "$S_ID" "$started" "$S_CMD" "deferred (not due until ${due})"
        DEFERRED+=("$S_ID")
        cr_unproved "deferred until ${due} (${WAIT_SAID}): ${S_ID}"
        echo "Deferred: ${S_ID} runs no sooner than ${due}; run it then with $(deferred_range "$S_ID")."
        CURRENT=""
        continue
      fi
      while (( $(date -u +%s) < not_before )); do
        echo "  ${S_ID} runs no sooner than $(date -u -d "@${not_before}" +%H:%M:%SZ) (${WAIT_SAID}); Ctrl-C and --from-step ${S_ID} also work."
        sleep "$POLL_SECS"
      done
    else
      stop_at "$i" STOPPED "cannot run yet: step ${ref} has no finish recorded"
    fi
  fi

  # A read that follows a person's act shows the act and waits for Enter; the
  # read then decides the step, so nothing is asked. A re-run shows it again,
  # and Enter alone carries on when the act is already done.
  if [[ -n "$S_ACT" ]]; then
    tty_discard_pending
    printf '%s\n' "$S_ACT" > /dev/tty
    printf '%s' "Press Enter once that is done (if it is already done, just press Enter); this step then reads the outcome. Ctrl-C stops the run here. " > /dev/tty
    if ! read -r _ < /dev/tty; then
      log_row "$S_ID" "$started" "-" failed "no Enter was read at the terminal"
      stop_at "$i" STOPPED "could not show its act: no Enter was read at the terminal"
    fi
  fi

  if (( S_HEAVY )); then
    resolve_command "$(health_before)"
    hreport="$(new_report)"
    hrc=0; run_child tty "$hreport" "" "${CMD_WORDS[@]}" || hrc=$?
    if (( hrc != 0 )); then
      said="$(first_error "$hreport")"
      hand_on "$hreport"
      rm -f -- "$hreport"
      log_row "$S_ID" "$started" "$(health_before)" "failed (health)" "${said:-exit ${hrc}}"
      stop_at "$i" STOPPED "was not started: the ${TARGET} host is not fit for a heavy step (${said:-its health read exited ${hrc}})"
    fi
    hand_on "$hreport"
    rm -f -- "$hreport"
    # Marked before the call, so an interrupt while the mute is being made
    # still lifts it on the way out.
    HEAVY_MUTED=1
    run_aside "$(mute_cmd)"
  fi

  if ! resolve_command "$S_CMD" 2>"${SCRATCH}/resolve.err"; then
    msg="$(tail -n 1 "${SCRATCH}/resolve.err")"
    log_row "$S_ID" "$started" "$S_CMD" failed "$msg"
    stop_at "$i" STOPPED "could not be prepared: ${msg}"
  fi
  CURRENT_CMD="${CMD_WORDS[*]}"
  notes=""

  out=""
  [[ "$S_KIND" == digest || "$S_PROOF" == stdout=* ]] && out="${SCRATCH}/${S_ID}.out"
  report="$(new_report)"
  CURRENT_RAN=1
  rc=0; run_child "$S_STDIN" "$report" "$out" "${CMD_WORDS[@]}" || rc=$?
  failed=""

  # The confirmation walk: a topic left pending defers, never stops; what it
  # confirmed is read afresh by the next step that needs mail.
  if [[ "$S_KIND" == mailwalk ]]; then
    MAIL_STATE=""
    if (( rc == 3 )); then
      hand_on "$report" warn
      rm -f -- "$report"
      log_row "$S_ID" "$started" "$CURRENT_CMD" "deferred (alarm mail not confirmed)"
      DEFERRED+=("$S_ID")
      cr_unproved "deferred until alarm mail is confirmed: ${S_ID}"
      echo "Deferred: ${S_ID} left a subscription pending; run it again with --from-step ${S_ID} once the emails are to hand."
      CURRENT=""
      continue
    fi
  fi
  # An apply whose exit says its outcome cannot be proved yet (a gate whose
  # alarm's metric is not arriving) defers, never stops: nothing failed, and
  # the run ends pending so the pass cannot read as done.
  if [[ "$S_PROOF" == defer=* && ",${S_PROOF#defer=}," == *",${rc},"* ]]; then
    hand_on "$report" warn
    rm -f -- "$report"
    log_row "$S_ID" "$started" "$CURRENT_CMD" "$NOT_YET_RESULT"
    DEFERRED+=("$S_ID")
    cr_unproved "deferred until its outcome can be proved: ${S_ID}"
    echo "Deferred: ${S_ID} could not prove its outcome yet (exit ${rc}); run it again later."
    CURRENT=""
    continue
  fi
  if [[ "$S_PROOF" == exit=* ]]; then
    [[ ",${S_PROOF#exit=}," == *",${rc},"* ]] || failed="exit ${rc}"
  else
    (( rc == 0 )) || failed="exit ${rc}"
  fi

  if [[ -z "$failed" ]]; then
    case "$S_PROOF" in
      fact=*)
        grep -qxF -- $'FACT\t'"${S_PROOF#fact=}" "$report" || failed="no ${S_PROOF#fact=} fact: the step changed nothing it can prove" ;;
      stdout=*)
        # One or more patterns joined by " && ", each of which must match a
        # line: a state spread over several lines is proved line by line. A
        # pattern grep cannot read fails the step rather than passing it.
        rest="${S_PROOF#stdout=}"
        while [[ -n "$rest" && -z "$failed" ]]; do
          one="${rest%% && *}"
          if [[ "$one" == "$rest" ]]; then rest=""; else rest="${rest#* && }"; fi
          grep -qE -- "$one" "$out" || failed="its output did not match ${one}"
        done ;;
      save)
        DIGESTS["$TARGET"]="$(grep -E '^DIGEST ' "$out" || [[ $? == 1 ]])"
        [[ -n "${DIGESTS[$TARGET]}" ]] || failed="it printed no digests" ;;
      match)
        now_digests="$(grep -E '^DIGEST ' "$out" || [[ $? == 1 ]])"
        if [[ -z "${DIGESTS[$TARGET]:-}" ]]; then failed="no digests were saved earlier in this run to compare with"
        elif [[ "$now_digests" != "${DIGESTS[$TARGET]}" ]]; then
          failed="the preserved tables changed: $(diff <(printf '%s\n' "${DIGESTS[$TARGET]}") <(printf '%s\n' "$now_digests") | grep -E '^>' | tr '\n' ' ' || [[ $? == 1 ]])"
        fi ;;
    esac
  fi

  # A step that names a fallback (the erasure replay a restore can leave
  # unfinished) runs it once, with no question first: every fallback asks for
  # its own APPLY before it changes anything, so a yes here would only be asked
  # twice. Its own errors become warnings only if the fallback then finishes the
  # work.
  if [[ -n "$failed" && -n "$S_FALLBACK" ]]; then
    echo "${S_ID} did not finish (${failed}). Running its fallback, ${S_FALLBACK}, which asks for its own APPLY."
    resolve_command "$S_FALLBACK" || stop_at "$i" STOPPED "its fallback could not be prepared"
    fallback_report="$(new_report)"
    CURRENT_RAN=1
    frc=0; run_child "$S_STDIN" "$fallback_report" "" "${CMD_WORDS[@]}" || frc=$?
    if (( frc == 0 )); then
      hand_on "$report" warn
      rm -f -- "$report"
      report="$fallback_report"
      failed=""
      notes="finished by --${S_FALLBACK##*--}"
    else
      hand_on "$fallback_report"
      rm -f -- "$fallback_report"
      failed="${failed}, and its fallback exit ${frc}"
    fi
  fi

  if [[ -n "$failed" ]]; then
    said="$(first_error "$report")"
    hand_on "$report"
    rm -f -- "$report"
    log_row "$S_ID" "$started" "$CURRENT_CMD" "failed (${failed%%:*})" "${said:-$failed}"
    stop_at "$i" STOPPED "failed (${failed})"
  fi
  hand_on "$report"
  rm -f -- "$report"

  # A proof command after an apply or an act confirms it.
  if [[ "$S_KIND" == once || "$S_KIND" == idem ]] && is_proof_command "$S_PROOF"; then
    if ! step_proves "$S_PROOF"; then
      cat -- "$PROOF_OUT"
      said="$(first_error "$PROOF_REPORT")"
      hand_on "$PROOF_REPORT"
      log_row "$S_ID" "$started" "$CURRENT_CMD" "failed (proof)" "${PROOF_SAID} does not prove it done${said:+: ${said}}"
      stop_at "$i" STOPPED "finished, but ${PROOF_SAID} does not prove it done"
    fi
    notes="${notes:+${notes}; }proved by ${PROOF_SAID}"
  fi
  log_row "$S_ID" "$started" "$CURRENT_CMD" ok "$notes"
  record_launch_results "$S_ID"
  cr_proved "${S_ID}: ${CURRENT_CMD}"
  CURRENT=""
  # Mail is forward again after a hold, so the outbound pause the hold set
  # comes off before anything later in the window needs mail.
  if [[ "${TARGET}:${PASS}:${S_ID}" == production:5:p4-2a ]]; then
    offer_owed p5-h1 p5-h3 "outbound mail is still paused by the mail hold"
  fi

  # The step is done and recorded; a critical alarm still firing after it, once
  # its own expected alarms have had time to clear, stops the run before the
  # next step.
  if (( S_HEAVY )); then
    done_id="$S_ID"
    resolve_command "$(health_after)"
    hreport="$(new_report)"
    hrc=0; run_child tty "$hreport" "" "${CMD_WORDS[@]}" || hrc=$?
    hand_on "$hreport"
    rm -f -- "$hreport"
    unmute_if_muted "$UNMUTE_WAIT_MINUTES"
    if (( hrc != 0 )); then
      if next="$(next_in_run "$i")"; then
        stop_at "$next" STOPPED "was not started: a critical ${TARGET} alarm is still in ALARM after ${done_id}"
      fi
      cr_error "a critical ${TARGET} alarm is still in ALARM after ${done_id}"
    fi
  fi
done

# ── Close ────────────────────────────────────────────────────────────────────
if ! uncommitted="$(git -C "${ROOT}/footbag_private_repo" status --porcelain 2>&1 | cut -c4- | tr '\n' ' ')"; then
  cr_warn "could not read the private checkout's git status, so its uncommitted files are not listed: ${uncommitted}"
  uncommitted=""
fi
[[ -n "${uncommitted// /}" ]] && cr_unproved "the private checkout has uncommitted files (${uncommitted% }); the maintainer commits them"
if (( FIRST > 0 )); then
  cr_unproved "the steps before ${FROM_STEP}: not run (--from-step)"
fi
if (( LAST < ${#STEPS[@]} - 1 )); then
  cr_unproved "the steps after ${TO_STEP}: not run (--to-step)"
fi
if [[ -n "$GROUP" ]]; then
  cr_unproved "the ${TARGET} steps outside the ${GROUP} group: not run (--group)"
  if (( CHANGED )); then cr_unproved "the ${GROUP} steps recorded ok and unchanged since: not run again (--changed)"; fi
fi
# A run that ends between p13m and p13o, a --to-step inside the zero-logins
# fire test, would leave its alarm armed just as a stop would, so it gets the
# same offer.
offer_gate_off
offer_owed_steps
# Everything that ran finished; what was passed over makes the run pending, and
# any error makes it a failure instead.
if (( ${#CR_ERRORS[@]} == 0 && ${#BLOCKED[@]} + ${#SKIPPED[@]} + ${#DEFERRED[@]} > 0 )); then
  pending=()
  (( ${#BLOCKED[@]} )) && pending+=("blocked ${BLOCKED[*]}")
  (( ${#SKIPPED[@]} )) && pending+=("skipped ${SKIPPED[*]}")
  (( ${#DEFERRED[@]} )) && pending+=("deferred ${DEFERRED[*]}")
  SITTING_VERDICT="PENDING: ${pending[0]}"
  for part in "${pending[@]:1}"; do SITTING_VERDICT+="; ${part}"; done
  cr_finish_with 3 PENDING
fi
cr_finish
