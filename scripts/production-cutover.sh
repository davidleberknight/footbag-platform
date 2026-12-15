#!/usr/bin/env bash
# production-cutover.sh
#
# The staged applies of the production cutover, one stage per apply, each one a
# change that sets several values in an environment's values file together and
# so cannot go through scripts/set-terraform-gate.sh, which sets one gate per
# apply. Every stage has the same shape: it proves its preconditions, shows the
# values-file change, takes a typed APPLY, writes the values through the
# file's symlink, applies through scripts/terraform-apply.sh, and verifies what
# is served. In run order: archive-base (pass 1), custom-domain, ses-domain,
# window and rehearsal (pass 2, after the zone move), with nip-io-removal once
# the origin hop is encrypted, and retained-names, which applies nothing, any
# time before launch, then record-switch (the freeze), launch, notice-raise
# (the rollback), my-removal (after launch, once the Workspace's primary
# domain has moved), and retained-removal (after launch, by the end date IFPA
# agreed for the legacy webmaster's kept names).
#
# WHY IT EXISTS.
#
# A cutover apply typed by hand is a values-file edit plus an apply, and the
# edit is where it goes wrong: a value pasted from the wrong place, a companion
# value forgotten, a second change already pending in the tree riding along
# under the cutover's name. Each stage owns its values, refuses a tree with
# anything else pending, and proves the outcome rather than the invocation.
#
# STAGE archive-base: the archive base stack, in pass 1, with no DNS.
#
# Turns on the members-only archive's own bucket and distribution on its
# cloudfront.net name. Three values change together:
#   enable_archive               true
#   archive_platform_url         the tree's platform_url output, which is the
#                                distribution's own https://<id>.cloudfront.net
#                                address while the custom domain is off. Left
#                                unset, the archive's gate pages are built
#                                pointing at the legacy site's address.
#   archive_signing_public_key   exactly what
#                                provision-archive-signing-key.sh tfvars prints,
#                                never retyped.
# Then the private key is stored in Parameter Store (which needs the parameter
# the apply creates) and scripts/verify-archive-edge.sh proves the edge: the
# gate page served, an unsigned request refused, a signed one let through.
#
# Turning the archive on is effectively one-way: the archive bucket carries
# prevent_destroy. So a run that stops part way is finished by running it
# again, never undone: values already written are left as they are, an apply
# not yet made is made, a key already stored is not stored again.
#
# STAGE custom-domain: the platform's own names, production only, pass 2.
#
# Puts the platform and the archive on their footbag.org names, in one apply:
#   enable_platform_custom_domain  true (the certificate for the apex, www and
#                                  preview, and the distribution's aliases)
#   enable_preview_record          true (preview, the pre-cutover name)
#   enable_archive_custom_domain   true (archive.footbag.org and its certificate)
#   archive_platform_url           https://preview.footbag.org, the platform's
#                                  address until the record switch clears it
# It proves pass 1's state (the archive stack and the mirror on, the alias and
# the notice off, the archive address the distribution's own), that the
# delegation converged at least 90000 seconds ago by the cutover log's
# zone-move section and is delegated now, and that the plan creates exactly the
# certificates, their validation, the preview and archive names and the two
# certificate-expiry alarms, destroys nothing, and moves the distribution and
# the host's base address. Any other in-place update the new names bring (the
# archive's distribution, parameters and gate pages among them) is listed
# before the APPLY, not refused. After the apply it asks CloudFront whether another
# distribution claims or overlaps any of the platform's names. --undo takes it
# all down again, the archive address back to the distribution's own.
#
# STAGE ses-domain: the SES domain identity, production only, pass 2.
#
#   ses_enable_domain_identity     true
#   ses_enable_domain_auth         true (the verification and DKIM records,
#                                  and the apply's wait, up to 45 minutes, on
#                                  SES verifying the domain)
# Together in one apply, after the same delegation wait as the custom domain.
# The plan creates exactly the identity, its DKIM, verification, records,
# topics and feedback setting, and changes nothing else. The sender cutover
# follows as its own script.
#
# STAGE window: the migration notice, before the record switch.
#
#   enable_cutover_notice          true (the edge function carries the notice;
#                                  the window alarms are removed while it is up)
# With the custom domain, the preview and the mirror on and the alias off.
# Run while the launch rehearsal is in progress, it is the rehearsal's return:
# rehearse_launch_base_address goes false in the same apply. --undo takes the
# notice down again, the alias still off.
#
# STAGE rehearsal: the launch dress rehearsal, from the window state.
#
#   enable_cutover_notice          false
#   rehearse_launch_base_address   true (the host is given www, which testers
#                                  reach through an edge address)
# Before the record switch only. Its APPLY attests the two things it cannot
# read: www and the apex in the Turnstile widget, and the outbox drained. The
# window stage returns from it.
#
# STAGE launch: the go-live cutover change, production only, in two runs.
#
# The first run, in the window after the record switch, publishes www as the
# host's base address while the notice is still up, and nothing else:
#   launch_www_base_address        true
# then stops for the code-only deploy that puts it on the host. The second
# run reads preview's robots.txt, which names www's sitemap only once the host
# is on www, and refuses until it does. It then lifts the notice and, in the
# same apply, removes every name not served from go-live, so www accepts form
# posts from the moment it serves the platform:
#   enable_cutover_notice          false (the platform serves www)
#   enable_preview_record          false (preview, the pre-cutover name, goes)
#   enable_legacy_mirror_records   false (every mirrored legacy name goes)
#   launch_www_base_address        false (www now follows from the notice off)
#   the "g" entry of each Workspace map, removed; my and *.my stay until the
#   IFPA secretary retires them, in the my-removal stage.
# Launch opens member sign-in to the public and the legacy names do not come
# back, so before it writes anything the stage proves:
#   - the window: the apex and www already point at the platform and the
#     cutover-day mail apply is on, without which removing the mirror deletes
#     the apex mail records;
#   - the ifpa mail records have left the mirror maps for the Workspace maps;
#   - on the second run only, the cutover log
#     (footbag_private_repo/cutover/CUTOVER_LOG.md, its T-0 section) records
#     the cutover-day mail results as passed, the admin@ receive-and-reply test
#     among them, since the legal page links admin@ as the public contact from
#     the moment of launch. The first run does not wait on them, so it and its
#     deploy can go ahead while the mail is still being tested;
#   - nothing else is pending in the tree;
#   - the plan with the new values is exactly the launch, read from Terraform's
#     JSON plan: it destroys only legacy mirror, preview and Workspace g
#     records and every one of those the state holds, and creates exactly the
#     cutover-window alarms the notice keeps absent (the zero-logins watch only
#     when it was armed);
#   - every name the values file mirrors (the keys of the legacy_mirror_*
#     maps and of legacy_apex_cname_records, read before anything is
#     written) leaves the zone in this plan, unless a Workspace map entry
#     keeps it or it is one of the legacy webmaster's retained names, and the
#     run prints each name's outcome for the cutover log;
#   - the retained names (legacy_retained_names, one line, with
#     legacy_retained_until): IFPA agreed to keep the legacy webmaster's own
#     subdomains until 2027-01-31 at the latest, so each listed name must be
#     in a mirror map, ride neither the apex nor www, and not
#     be one of IFPA's own names, and the end date must be set, a real day,
#     not past 2027-01-31 and not already gone; the plan must keep every one
#     of their mirror records, and destroying one is refused.
# It prints the reverse lookups of the legacy addresses for the cutover log
# (recorded, never a stop), shows the change, takes a typed APPLY, writes the
# values through the link, applies through scripts/terraform-apply.sh, and
# proves the tree then plans clean. A run that stops after the write is
# finished by running it again: it checks the pending plan is still exactly the
# launch and applies it. The launch checks and the mail resume that follow are
# their own steps. Run again after the notice raise, it is the rollback's
# re-lift, in the same two runs.
#
# STAGE record-switch: the switch at the write-freeze, production only.
#
# Points the apex and www at the platform, behind the migration notice, and
# arms the sign-in watch for launch, in one apply:
#   enable_apex_alias_records    true (the apex and www leave the legacy host)
#   enable_cutover_login_alarm   true (created only once launch lifts the
#                                notice, and on from here until the 48-hour
#                                watch after launch closes)
#   archive_platform_url         "" (the archive's gate pages point at www,
#                                the platform's address from launch on)
# The legacy names that are CNAMEs onto the apex or www ride the switched
# names, so the same apply removes them: Terraform holds them only while the
# alias is off. Nothing reaches the legacy site by name afterwards, so before
# it writes anything the stage proves:
#   - the window: the custom domain, the preview, the notice and the legacy
#     mirror all on, and no launch rehearsal in progress;
#   - nothing else is pending in the tree;
#   - the plan with the new values is exactly the switch, read from
#     Terraform's JSON plan: it switches the apex and www records, creates
#     their IPv6 pair, destroys every apex-riding CNAME the state holds, each
#     name the values file's legacy_apex_cname_records lists among them, and
#     destroys nothing else.
# What must precede the switch (the final crawl, the saved election results)
# cannot be read from here, so the sentence before the typed APPLY states it and the operator's
# APPLY attests it. A run that stops after the write is finished by running it
# again. The record lookups and the notice check that follow are their own
# steps.
#
# STAGE notice-raise: the migration notice raised again, production only.
#
# The rollback's first step, after launch: takes the public names out of
# service while preview serves the platform to the operator, in one apply:
#   enable_cutover_notice   true
#   enable_preview_record   true (the notice needs it: preview is then the
#                           only name reaching the platform)
# It proves the apex is switched and the custom domain on (with the alias off
# this is before the window, which is not a rollback), no launch rehearsal in
# progress, nothing else pending, and that the plan is exactly the raise: it
# changes the edge function, creates the preview pair, and destroys only the
# cutover-window alarms the notice keeps absent, every one the state holds.
# Lifting the notice again afterwards is the launch stage, run again. The
# preview base-address deploy and the checks that follow are their own steps.
#
# STAGE nip-io-removal: the third-party origin name, production only, pass 2.
#
# Until the hop from CloudFront to the origin is encrypted, CloudFront reaches
# the host through lightsail_origin_dns, a name a third party's wildcard DNS
# service answers, so that service is a dependency of every request. Once the
# hop runs https-only to the platform's own origin name the value is no longer
# read, and this stage takes the assignment, and the comment paragraph directly
# above it, out of the values file. It proves enable_origin_record,
# enable_origin_https and close_origin_port_80 are on, that the live
# distribution reaches its origin https-only, and that nothing else is pending.
# Because the value is no longer read, the plan without it must show no change
# at all, so nothing is applied: the clean plan before and after the write is
# the proof. Afterwards, turning enable_origin_https off is refused at plan
# until a resolvable name is set again.
#
# STAGE my-removal: the Workspace's my names, production only, after launch.
#
# The IFPA secretary's decision keeps the my mail routing and sender policy
# and the *.my site names until Google has made footbag.org the Workspace's
# primary domain, since removing them earlier stops every @my address. Once
# it has, this stage removes the my entry from workspace_mx_records and
# workspace_txt_records and every *.my entry from workspace_cname_records, in
# one apply, every other line kept. It proves production is launched (the
# notice, the preview and the mirror off, the apex switched, no g entry left)
# and that the plan destroys exactly those records, every one the state holds,
# and creates and updates nothing. Google's primary domain cannot be read from
# here, so the operator's APPLY attests it. After the apply it asks a Route 53
# nameserver for each removed name and requires NXDOMAIN for each. Route 53
# answers NXDOMAIN for a name that holds records only below it, so my itself
# answering NXDOMAIN does not prove the *.my names gone; each is asked. A
# re-run after the apply landed no longer knows the *.my names, so it asks for
# my alone and says so.
#
# STAGE retained-names: which of the legacy webmaster's names the launch keeps,
# production only, any time before launch.
#
# Writes legacy_retained_names and legacy_retained_until, and applies nothing:
# the launch reads them when it takes the mirror down. With no --names it keeps
# every mirrored name that can be kept, which is all but those riding the apex
# and IFPA's own, and prints the ones that cannot. --names narrows the list,
# and --names "" empties it again. Running it again replaces the list.
#
# STAGE retained-removal: the legacy webmaster's kept names, production only,
# after launch, on or before legacy_retained_until.
#
# The launch keeps the legacy webmaster's listed subdomains so he can move
# them off footbag.org; IFPA agreed to keep them until 2027-01-31 at the
# latest, finished or not. This stage empties legacy_retained_names (and
# clears legacy_retained_until), every other line kept, and applies. It
# proves production is launched (the notice, the preview and the mirror off,
# the apex switched), that nothing else is pending, and that the plan destroys
# only legacy mirror records, every one the state holds, and creates and
# updates nothing. After the apply it asks a Route 53 nameserver for each
# removed name and requires NXDOMAIN. A re-run after the write finishes the
# apply, asking for the names the pending plan removes; a re-run after it
# finished reports it done and asks nothing, since no record of the names is
# left.
#
# WHAT IT REFUSES.
#   - Any stage it does not know, and a target other than staging or production.
#   - Every stage but archive-base anywhere but production; on production,
#     any of its preconditions above unmet, or its settings half written.
#   - --undo for any stage but custom-domain and window.
#   - The custom-domain and ses-domain stages before the delegation has
#     converged 90000 seconds, with no convergence time in the cutover log,
#     or with footbag.org not delegated to the Route 53 zone now.
#   - Every stage but the launch while the launch's first run has published
#     www, and every stage but the window's return during the rehearsal;
#     archive-base, ses-domain and nip-io-removal check neither.
#   - A launch whose values file names no mirrored legacy name, since it would
#     have nothing to check the plan's removals against.
#   - A values file that is missing, or a symlink pointing at nothing: the
#     private operations checkout is absent, and nothing is improvised.
#   - A tree with other changes pending before the write, or, on a re-run, any
#     pending change beyond the archive stack itself.
#   - A platform_url that is not a cloudfront.net address: once the custom
#     domain is on, the archive's address is the preview's, set by a later stage.
#   - Values already set on a machine without this environment's signing key,
#     because neither the key in the file nor the edge can then be checked.
#   - The nip.io removal before the hop is https-only with port 80 closed, with
#     lightsail_origin_dns set more than once, or when the plan without it
#     would change anything.
#   - The my removal before launch, or with a plan that touches anything but
#     the my and *.my records.
#   - A launch whose retained-name list is not one line, names a name the
#     mirror maps lack, one riding the apex or www or one of
#     IFPA's own, or carries no end date, an unreal one, one past 2027-01-31
#     or one already gone; or a launch plan destroying a retained record.
#   - Choosing the retained names once the launch has taken the mirror down,
#     during the launch rehearsal or between the launch's two runs.
#   - The retained-name removal before launch, or with a plan that touches
#     anything but legacy mirror records.
#   - A write without a terminal to confirm on, unless --yes is given; the
#     production apply then still asks for its own typed APPLY.
#   - --yes on my-removal, nip-io-removal, retained-names and
#     retained-removal, which ask at the terminal every time (a dry run
#     excepted).
#
# Usage:
#   scripts/production-cutover.sh --target staging --stage archive-base --dry-run
#   scripts/production-cutover.sh --target staging --stage archive-base
#   scripts/production-cutover.sh --target production --stage archive-base
#   scripts/production-cutover.sh --target production --stage custom-domain
#   scripts/production-cutover.sh --target production --stage custom-domain --undo
#   scripts/production-cutover.sh --target production --stage ses-domain
#   scripts/production-cutover.sh --target production --stage window
#   scripts/production-cutover.sh --target production --stage window --undo
#   scripts/production-cutover.sh --target production --stage rehearsal
#   scripts/production-cutover.sh --target production --stage launch --dry-run
#   scripts/production-cutover.sh --target production --stage launch
#   scripts/production-cutover.sh --target production --stage record-switch
#   scripts/production-cutover.sh --target production --stage notice-raise
#   scripts/production-cutover.sh --target production --stage nip-io-removal
#   scripts/production-cutover.sh --target production --stage retained-names
#   scripts/production-cutover.sh --target production --stage my-removal
#   scripts/production-cutover.sh --target production --stage retained-removal
#
# Flags:
#   --target staging|production   The environment (required).
#   --stage <stage>               The stage to run (required): archive-base,
#                                 custom-domain, ses-domain, window, rehearsal,
#                                 nip-io-removal, retained-names,
#                                 record-switch, launch, notice-raise,
#                                 my-removal or retained-removal.
#   --undo                        Take the custom domain or the window down
#                                 again (those two stages only).
#   --names "<a> <b>"             The names to keep, in place of all that can be
#                                 (the retained-names stage only).
#   --dry-run                     Show what the stage would change, and stop.
#   --yes                         Take the values-file confirmation as given.
#                                 The production apply still asks its own.
#                                 Refused on my-removal, nip-io-removal,
#                                 retained-names and retained-removal.
#
# Test seams, each announced on stderr, because a stubbed run proves nothing:
#   PRODUCTION_CUTOVER_TERRAFORM_BIN   terraform
#   PRODUCTION_CUTOVER_APPLY_CMD       scripts/terraform-apply.sh
#   PRODUCTION_CUTOVER_KEY_CMD         scripts/provision-archive-signing-key.sh
#   PRODUCTION_CUTOVER_VERIFY_CMD      scripts/verify-archive-edge.sh
#   PRODUCTION_CUTOVER_KEY_DIR         where the signing keys live (~/AWS)
#   PRODUCTION_CUTOVER_DIG_BIN         dig
#   PRODUCTION_CUTOVER_AWS_BIN         aws (the custom domain's alias check,
#                                      and the nip.io removal's origin read)
#   PRODUCTION_CUTOVER_CURL_BIN        curl (the launch's base-address check)
#   PRODUCTION_CUTOVER_LOG             the cutover log
#   PRODUCTION_CUTOVER_NOW             now, in epoch seconds, against which
#                                      the delegation wait is measured
#   PRODUCTION_CUTOVER_TODAY           today's date, YYYY-MM-DD, against which
#                                      legacy_retained_until is judged
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/closing-report.sh
source "${REPO_ROOT}/scripts/lib/closing-report.sh"
# shellcheck source=lib/host-env-remote.sh
source "${REPO_ROOT}/scripts/lib/host-env-remote.sh"
# shellcheck source=lib/delegation-converged.sh
source "${REPO_ROOT}/scripts/lib/delegation-converged.sh"

TARGET=""
STAGE=""
DRY_RUN=0
UNDO=0
NAMES=""
NAMES_GIVEN=0

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET="${2:-}"
      shift 2 || { cr_error "--target requires an argument"; exit 2; }
      ;;
    --stage)
      STAGE="${2:-}"
      shift 2 || { cr_error "--stage requires a stage name"; exit 2; }
      ;;
    --dry-run) DRY_RUN=1; shift ;;
    --undo) UNDO=1; shift ;;
    --names)
      NAMES="${2:-}"; NAMES_GIVEN=1
      shift 2 || { cr_error "--names requires an argument"; exit 2; }
      ;;
    # Parsed after the library is sourced, which assigns ASSUME_YES
    # unconditionally, so only this flag can set it.
    --yes) ASSUME_YES="yes"; shift ;;
    --help|-h) usage; cr_finish ;;
    *) cr_error "unknown argument '$1'"; exit 2 ;;
  esac
done

require_target "$TARGET" staging production || exit 2
# These four stages rewrite the values file and decide which names last, so --yes,
# which would answer their typed APPLY in advance, is refused; a dry run
# changes nothing.
if [[ "$ASSUME_YES" == "yes" && ( "$STAGE" == "my-removal" || "$STAGE" == "nip-io-removal" || "$STAGE" == "retained-names" || "$STAGE" == "retained-removal" ) ]] && (( ! DRY_RUN )); then
  cr_error "--yes does not carry this stage; it asks at the terminal every time."
  exit 2
fi

STAGES_IN_ORDER="archive-base, custom-domain, ses-domain, window, rehearsal, nip-io-removal, retained-names, record-switch, launch, notice-raise, my-removal, retained-removal"

if (( NAMES_GIVEN )) && [[ "$STAGE" != retained-names ]]; then
  cr_error "--names is the retained-names stage's own"
  exit 2
fi
case "$STAGE" in
  archive-base|custom-domain|ses-domain|window|rehearsal|nip-io-removal|retained-names|record-switch|launch|notice-raise|my-removal|retained-removal) ;;
  "") cr_error "--stage is required (one of: ${STAGES_IN_ORDER})"; exit 2 ;;
  *) cr_error "unknown stage '${STAGE}' (one of: ${STAGES_IN_ORDER})"; exit 2 ;;
esac
if (( UNDO )) && [[ "$STAGE" != custom-domain && "$STAGE" != window ]]; then
  cr_error "--undo is the custom-domain and window stages' own; stage ${STAGE} is undone by a later stage, not by itself"
  exit 2
fi
if [[ "$STAGE" != archive-base && "$TARGET" != production ]]; then
  cr_error "the ${STAGE} stage runs on production only: ${TARGET} has no cutover notice and no legacy mirror"
  exit 2
fi

TF_DIR="${REPO_ROOT}/terraform/${TARGET}"

# The seams, announced, because a stubbed run proves nothing about the estate.
TF_BIN="${PRODUCTION_CUTOVER_TERRAFORM_BIN:-terraform}"
APPLY_CMD="${PRODUCTION_CUTOVER_APPLY_CMD:-${REPO_ROOT}/scripts/terraform-apply.sh}"
KEY_CMD="${PRODUCTION_CUTOVER_KEY_CMD:-${REPO_ROOT}/scripts/provision-archive-signing-key.sh}"
VERIFY_CMD="${PRODUCTION_CUTOVER_VERIFY_CMD:-${REPO_ROOT}/scripts/verify-archive-edge.sh}"
KEY_DIR="${PRODUCTION_CUTOVER_KEY_DIR:-${HOME}/AWS}"
DIG_BIN="${PRODUCTION_CUTOVER_DIG_BIN:-dig}"
AWS_BIN="${PRODUCTION_CUTOVER_AWS_BIN:-aws}"
CURL_BIN="${PRODUCTION_CUTOVER_CURL_BIN:-curl}"
LOG_PATH="${PRODUCTION_CUTOVER_LOG:-${REPO_ROOT}/footbag_private_repo/cutover/CUTOVER_LOG.md}"
for seam in PRODUCTION_CUTOVER_TERRAFORM_BIN PRODUCTION_CUTOVER_APPLY_CMD \
            PRODUCTION_CUTOVER_KEY_CMD PRODUCTION_CUTOVER_VERIFY_CMD PRODUCTION_CUTOVER_KEY_DIR \
            PRODUCTION_CUTOVER_DIG_BIN PRODUCTION_CUTOVER_AWS_BIN PRODUCTION_CUTOVER_CURL_BIN \
            PRODUCTION_CUTOVER_LOG PRODUCTION_CUTOVER_TODAY PRODUCTION_CUTOVER_NOW; do
  if [[ -n "${!seam:-}" ]]; then
    echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
  fi
done
# The origin read the nip.io removal makes goes through the same two seams.
ORIGIN_TLS_AWS_BIN="$AWS_BIN"
TF_OUTPUT_BIN="$TF_BIN"
# shellcheck source=lib/origin-tls.sh
source "${REPO_ROOT}/scripts/lib/origin-tls.sh"
KEY_ARGS=(--target "$TARGET")
[[ -n "${PRODUCTION_CUTOVER_KEY_DIR:-}" ]] && KEY_ARGS+=(--key-dir "$KEY_DIR")
PRIVATE_KEY="${KEY_DIR}/archive-signing-key-${TARGET}.pem"

# The values file. A missing file or a dangling link means the private
# operations checkout is not on this machine, and no environment can be
# applied without it.
TFVARS_LINK="${TF_DIR}/terraform.tfvars"
if [[ -L "$TFVARS_LINK" && ! -e "$TFVARS_LINK" ]]; then
  cr_die "terraform/${TARGET}/terraform.tfvars points at nothing: the private operations checkout is absent, and this script never improvises a values file."
fi
if [[ ! -e "$TFVARS_LINK" ]]; then
  cr_die "terraform/${TARGET}/terraform.tfvars does not exist: the private operations checkout is not linked here, and this script never improvises a values file."
fi
TFVARS_PATH="$(resolve_tfvars_target "$TFVARS_LINK" "$REPO_ROOT")" \
  || cr_die "the values file for ${TARGET} cannot be written safely; nothing was changed."

# The values file carries operator addresses, and its companion secrets file
# carries vault-governed values. Neither is printed or diffed in full: the only
# lines of it shown are this stage's own three settings, and the rewritten file
# is held in this shell's memory and written back with the printf builtin, so
# its content never sits in another process's argv; the only temp file it
# passes through is the atomic rewrite's copy beside the real file, which
# takes the file's mode and is removed by a trap.

# Every terraform call below reaches the state backend, so the identity is
# settled and proved once, here. A run with terraform stubbed reaches nothing.
if [[ -z "${PRODUCTION_CUTOVER_TERRAFORM_BIN:-}" ]]; then
  # shellcheck source=lib/aws-profile.sh
  source "${REPO_ROOT}/scripts/lib/aws-profile.sh"
  aws_profile_ensure || cr_die "no AWS identity to plan or apply ${TARGET} with; nothing was changed."
fi

# ── Reading the three settings ───────────────────────────────────────────────

FLAG_PATTERN='^[[:space:]]*enable_archive[[:space:]]*='
URL_PATTERN='^[[:space:]]*archive_platform_url[[:space:]]*='

# The last assignment of enable_archive, which is the one terraform reads;
# empty when the file sets none. grep finding no line is an answer.
read_flag() {
  grep -E "$FLAG_PATTERN" "$1" | tail -n 1 \
    | sed -E 's/^[^=]*=[[:space:]]*"?([a-z]+)"?.*/\1/' || [[ $? == 1 ]]
}

read_url() {
  grep -E "$URL_PATTERN" "$1" | tail -n 1 \
    | sed -E 's/^[^=]*=[[:space:]]*"([^"]*)".*/\1/' || [[ $? == 1 ]]
}

# The public key's whole assignment as written: one line, or a heredoc through
# its closing EOT. The last one in the file, as terraform reads.
read_key_block() {
  awk '
    /^[ \t]*archive_signing_public_key[ \t]*=/ {
      block = $0 "\n"
      inside = ($0 ~ /<</)
      next
    }
    inside {
      block = block $0 "\n"
      if ($0 ~ /^[ \t]*EOT[ \t]*$/) inside = 0
      next
    }
    END { printf "%s", block }
  ' "$1"
}

# The file with the three settings taken out, comments and every other line
# kept. Two files whose stripped forms match differ only in these settings.
strip_settings() {
  awk '
    /^[ \t]*archive_signing_public_key[ \t]*=/ { inside = ($0 ~ /<</); next }
    inside { if ($0 ~ /^[ \t]*EOT[ \t]*$/) inside = 0; next }
    /^[ \t]*(enable_archive|archive_platform_url)[ \t]*=/ { next }
    { print }
  ' "$1"
}

# Terraform's diagnostic titles ("Error: ..."), joined on one line, or a note
# that it printed none. Never the lines beneath a title, which can quote the
# values or secrets file.
error_titles() {
  local titles
  titles="$(grep -E '^Error: ' | paste -sd ';' - || [[ $? == 1 ]])"
  printf '%s' "${titles:-no error title printed}"
}

# A read-only plan of the tree, extra arguments appended, with its exit status
# in PLAN_RC and its output in PLAN_OUT, held in memory and never printed whole.
# Its Error and Warning titles reach the closing report; the lines under them
# do not.
plan_tree() {
  PLAN_RC=0
  PLAN_OUT="$("$TF_BIN" -chdir="$TF_DIR" plan -input=false -no-color -detailed-exitcode "$@" 2>&1)" \
    || PLAN_RC=$?
  local line
  while IFS= read -r line; do
    case "$line" in
      "Error: "*) cr_error "terraform plan: ${line}" ;;
      "Warning: "*) cr_warn "terraform plan: ${line}" ;;
    esac
  done <<<"$PLAN_OUT"
}

# A jq definition the stage plan checks share: a resource change's actions
# joined by commas, except that a replacement Terraform plans because the
# object is tainted reads as a create. An apply that fails part way leaves what
# it half made tainted, and the re-run that finishes the stage plans to replace
# it; read as a create, it passes only where the stage may create that address.
# Terraform marks such a change with the action reason replace_because_tainted.
# Its reasons are display hints that may change, so a replacement without that
# reason is still refused, as every other replacement is.
TAINTED_AS_CREATE='
  def tainted_as_create: (.change.actions | join(",")) as $x
    | if ($x == "delete,create" or $x == "create,delete") and .action_reason == "replace_because_tainted"
      then "create" else $x end;'

# Reads a saved plan as Terraform's JSON plan representation and prints one
# line per pending change that is not the archive base stack's; nothing printed
# means every change is. A declaration belongs to the stack when its count or
# its arguments name the archive flag, or a declaration whose count is gated on
# it, and its count or for_each does not name the custom-domain flag: those
# declarations are the custom domain, which a later stage owns. An argument
# that only switches on that flag, such as the distribution's aliases, does
# not take a declaration out of the stack.
# Nothing of the stack may be destroyed outright: a replacement
# is how Terraform finishes a resource an interrupted apply left half made.
archive_resume_problems() {
  jq -r '
    def refs: [.. | objects | .references? // empty | .[]];
    (.configuration.root_module.resources // error("no configuration")) as $cfg
    | [$cfg[] | select(.mode == "managed")
        | select(.count_expression.references // [] | index("var.enable_archive"))
        | .address] as $gated
    | [$cfg[] | select(.mode == "managed")
        | select((.count_expression.references // []) + (.for_each_expression.references // [])
            | index("var.enable_archive_custom_domain") | not)
        | select(.address as $a | ($gated | index($a))
            or (refs | any(. == "var.enable_archive" or IN($gated[]))))
        | .address] as $stack
    | (.resource_changes // error("no resource changes"))[]
    | select(.mode == "managed")
    | (.change.actions | join(",")) as $x
    | select($x != "no-op")
    | (.address | sub("\\[[^\\]]*\\]$"; "")) as $base
    | if $x == "delete" then "would destroy \(.address)"
      elif ($stack | index($base)) then empty
      else "would \($x | sub("^delete,create$|^create,delete$"; "replace")) \(.address), which is not part of the archive base stack"
      end
  '
}

# Plans the current values into a private saved plan and refuses the resume
# unless every pending change is the archive base stack's. The saved plan can
# hold secrets, so it lives in a mode-700 directory removed on every exit, and
# only addresses and actions are read out of it.
check_archive_resume_plan() {
  local plan_tmp plan_file json problems p
  plan_tmp="$(mktemp -d)"
  chmod 700 "$plan_tmp"
  cr_cleanup rm -rf "$plan_tmp"
  plan_file="${plan_tmp}/archive.tfplan"
  plan_tree -lock=false -out="$plan_file"
  case "$PLAN_RC" in
    2) ;;
    0)
      echo "The saved plan shows nothing pending after all; applying to be sure the state matches."
      return 0
      ;;
    *)
      cr_error "the read-only saved plan of ${TARGET} failed (exit ${PLAN_RC}); nothing was applied"
      cr_unproved "the archive base stack on ${TARGET}: terraform could not tell what is pending"
      cr_finish
      ;;
  esac
  json="$("$TF_BIN" -chdir="$TF_DIR" show -json "$plan_file" 2>/dev/null)" \
    || cr_die "terraform show -json of the pending plan failed; nothing was applied."
  problems="$(archive_resume_problems <<<"$json" 2>/dev/null)" \
    || cr_die "the pending plan could not be read as Terraform's JSON plan, so what is pending is unknown; nothing was applied. Read a plain plan with scripts/terraform-apply.sh --target ${TARGET}"
  if [[ -n "$problems" ]]; then
    while IFS= read -r p; do cr_error "pending plan: ${p}"; done <<<"$problems"
    refuse_other_pending
  fi
}

refuse_other_pending() {
  grep -E '^Plan: ' <<<"$PLAN_OUT" || [[ $? == 1 ]]
  cr_error "other changes are pending in the ${TARGET} tree besides the archive base stack; apply them first with scripts/terraform-apply.sh --target ${TARGET}, then re-run. The values file is unchanged and nothing was applied"
  cr_unproved "the archive base stack on ${TARGET}: refused with other changes pending"
  cr_finish
}

echo "== production cutover: stage ${STAGE} on ${TARGET} =="
echo "values file: ${TFVARS_PATH}"

# ── STAGE launch ─────────────────────────────────────────────────────────────

LAUNCH_FLAG_PATTERN='^[[:space:]]*(enable_cutover_notice|enable_preview_record|enable_legacy_mirror_records|launch_www_base_address)[[:space:]]*='

# The last assignment of a true/false setting, which is the one terraform
# reads; empty when the file sets none. grep finding no line is an answer.
read_bool() {
  grep -E "^[[:space:]]*$1[[:space:]]*=" "$2" | tail -n 1 \
    | sed -E 's/^[^=]*=[[:space:]]*"?([a-z]+)"?.*/\1/' || [[ $? == 1 ]]
}

# The keys a top-level map setting declares, one per line. Brackets are counted
# so a key's multi-line list is read as one entry.
map_keys() {
  awk -v name="$1" '
    $0 ~ "^[ \t]*" name "[ \t]*=[ \t]*[{]" { if ($0 !~ /[{][ \t]*[}]/) { inside = 1; depth = 0 }; next }
    inside && depth == 0 && /^[ \t]*[}]/ { inside = 0; next }
    inside {
      if (depth == 0 && $0 ~ /^[ \t]*"[^"]*"[ \t]*=/) {
        k = $0; sub(/^[ \t]*"/, "", k); sub(/".*/, "", k); print k
      }
      line = $0; o = gsub(/\[/, "", line); line = $0; c = gsub(/\]/, "", line); depth += o - c
    }
  ' "$2"
}

# The file with every entry whose key matches the given pattern (an extended
# regular expression over the key alone) taken out of each Workspace map,
# every other line kept as written. The g prefix domain retires in the launch
# apply; my and *.my stay until the IFPA secretary retires them, in the
# my-removal stage. Exits 3 when a Workspace map or a dropped entry never
# closes, since the bracket count would otherwise carry the drop on to the end
# of the file. The pattern reaches awk through the environment, because awk
# processes backslash escapes in a -v assignment and would read "\." as ".".
drop_workspace_entries() {
  DROP_KEYS="$2" awk '
    /^[ \t]*workspace_(mx|txt|cname)_records[ \t]*=[ \t]*[{]/ && !/[{][ \t]*[}]/ { if (inside) bad = 1; inside = 1; depth = 0; print; next }
    inside && !skipping && depth == 0 && /^[ \t]*[}]/ { inside = 0; print; next }
    inside {
      line = $0; o = gsub(/\[/, "", line); line = $0; c = gsub(/\]/, "", line)
      if (skipping) { depth += o - c; if (depth <= 0) { skipping = 0; depth = 0 }; next }
      k = ""
      if (depth == 0 && $0 ~ /^[ \t]*"[^"]*"[ \t]*=/) { k = $0; sub(/^[ \t]*"/, "", k); sub(/".*/, "", k) }
      if (k != "" && k ~ ENVIRON["DROP_KEYS"]) { depth = o - c; if (depth > 0) skipping = 1; else depth = 0; next }
      depth += o - c
      print; next
    }
    { print }
    END { if (inside || skipping || bad) exit 3 }
  ' "$1"
}

# A top-level map setting as written, its first line through its closing brace.
map_block() {
  awk -v name="$1" '
    $0 ~ "^[ \t]*" name "[ \t]*=" { inside = 1 }
    inside { print; if ($0 ~ /^[}]/ || $0 ~ /[{][ \t]*[}]/) inside = 0 }
  ' "$2"
}

# The legacy webmaster's subdomains the launch keeps, from the values file:
# legacy_retained_names, one line, as RETAINED (one name per line) and
# RETAINED_JSON, with RETAINED_SET 1 when the file sets it at all, even to an
# empty list, and legacy_retained_until as RETAINED_UNTIL. Only the
# one-line form is read, so a list spread over several lines is refused
# rather than half read. IFPA agreed an end date of 2027-01-31 at the latest.
RETAINED_LAST_DAY="2027-01-31"
RETAINED_NAMES_PATTERN='^[[:space:]]*legacy_retained_names[[:space:]]*='
RETAINED_UNTIL_PATTERN='^[[:space:]]*legacy_retained_until[[:space:]]*='
RETAINED=""
RETAINED_SET=0
RETAINED_JSON='[]'
RETAINED_UNTIL=""
load_retained() {
  local lines last
  lines="$(grep -E "$RETAINED_NAMES_PATTERN" "$TFVARS_PATH" || [[ $? == 1 ]])"
  RETAINED=""
  RETAINED_SET=0
  if [[ -n "$lines" ]]; then
    RETAINED_SET=1
    while IFS= read -r last; do
      [[ "$last" =~ ^[[:space:]]*legacy_retained_names[[:space:]]*=[[:space:]]*\[([[:space:]]*\"[a-z0-9.-]+\"[[:space:]]*,?)*[[:space:]]*\][[:space:]]*(#.*)?$ ]] \
        || cr_die "legacy_retained_names in the values file is not one line of quoted lowercase names in brackets, such as legacy_retained_names = [\"lists\", \"juggle\"]; it is read only in that form. Nothing was changed."
    done <<<"$lines"
    last="$(tail -n 1 <<<"$lines")"
    RETAINED="$(sed -E 's/#.*$//' <<<"$last" | grep -oE '"[a-z0-9.-]+"' | tr -d '"' | sort -u || [[ $? == 1 ]])"
  fi
  RETAINED_UNTIL="$(grep -E "$RETAINED_UNTIL_PATTERN" "$TFVARS_PATH" | tail -n 1 \
    | sed -E 's/^[^=]*=[[:space:]]*"([^"]*)".*/\1/' || [[ $? == 1 ]])"
  if [[ -n "$RETAINED" ]]; then
    RETAINED_JSON="$(jq -R . <<<"$RETAINED" | jq -cs .)"
  else
    RETAINED_JSON='[]'
  fi
}

# Refuses a retained list the launch could not keep faithfully. Each name is
# a key of a mirror map, never a name riding
# the apex or www and never IFPA's own; the end date is set, a real day, not
# past the agreed last day and not already gone. Prints each kept name.
require_retained_sound() {
  local today n
  [[ -n "$RETAINED" ]] || return 0
  [[ -n "$RETAINED_UNTIL" ]] \
    || cr_die "legacy_retained_names lists names to keep but legacy_retained_until is not set; run the retained-names stage again, which sets it to ${RETAINED_LAST_DAY}. Nothing was changed."
  [[ "$RETAINED_UNTIL" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] && date -d "$RETAINED_UNTIL" +%F >/dev/null 2>&1 \
    && [[ "$(date -d "$RETAINED_UNTIL" +%F)" == "$RETAINED_UNTIL" ]] \
    || cr_die "legacy_retained_until reads '${RETAINED_UNTIL}', not a day written YYYY-MM-DD. Nothing was changed."
  [[ ! "$RETAINED_UNTIL" > "$RETAINED_LAST_DAY" ]] \
    || cr_die "legacy_retained_until is ${RETAINED_UNTIL}, after ${RETAINED_LAST_DAY}, the end date IFPA agreed for the legacy webmaster's subdomains. Nothing was changed."
  today="${PRODUCTION_CUTOVER_TODAY:-$(date -u +%F)}"
  [[ ! "$RETAINED_UNTIL" < "$today" ]] \
    || cr_die "legacy_retained_until is ${RETAINED_UNTIL}, already past (today is ${today}): the retention has ended, so nothing is kept. Before launch the retained-removal stage cannot run, since it acts on a launched zone; clear the list instead with bash scripts/production-cutover.sh --target production --stage retained-names --names \"\", then run the launch again, which removes those names with the rest of the mirror. Nothing was changed."
  while IFS= read -r n; do
    case "$n" in
      g|ifpa|my|www|preview|archive|origin)
        cr_die "legacy_retained_names names ${n}, one of IFPA's own names, which the launch never keeps for the legacy webmaster. Nothing was changed." ;;
    esac
    grep -qx -- "$n" <<<"$(map_keys legacy_apex_cname_records "$TFVARS_PATH")" \
      && cr_die "legacy_retained_names names ${n}, which rides the apex or www and would follow it onto the platform rather than keep serving the legacy host. Nothing was changed."
    local m held=0
    for m in legacy_mirror_a_records legacy_mirror_cname_records legacy_mirror_mx_records legacy_mirror_txt_records; do
      grep -qx -- "$n" <<<"$(map_keys "$m" "$TFVARS_PATH")" && held=1
    done
    (( held )) \
      || cr_die "legacy_retained_names names ${n}, which no legacy mirror map carries, so there is no record to keep. Nothing was changed."
    echo "  kept until ${RETAINED_UNTIL} for the legacy webmaster: ${n}"
  done <<<"$RETAINED"
}

# The Value cell of the row whose first cell starts with the given text, in the
# cutover log section given second (the T-0 section, 4b, by default); exit 1
# when no such row exists.
log_value() { cutover_log_value "$LOG_PATH" "$1" "${2:-4b}"; }

# Launch opens the site to every visitor, so it waits on the cutover-day mail
# results being recorded: the mail apply, its record check, the outside tests,
# the admin@ receive-and-reply test the legal page's contact link depends on,
# the certificate-address bounce test and the alarm receipts. The work-queue
# area groups, their owners and their digests are not among them: no visitor
# depends on them, and all are set up after launch, the digests once mail is
# built against www, because one queued before it would carry preview links the
# launch removes. Each row's first cell, then the word its value must start
# with.
LAUNCH_LOG_ROWS=(
  "Mail apply|applied"
  "\`scripts/verify-mail-records.sh --stage mail-day\` passes|pass"
  "Outside tests|pass"
  "\`admin@\` receive-and-reply test|pass"
  "Certificate-address bounce test|pass"
  "Alarm subscriptions confirmed|pass"
  "Test alarm|pass"
)

launch_log_gate() {
  [[ -f "$LOG_PATH" ]] || cr_die "no cutover log at ${LOG_PATH}: launch waits on the cutover-day mail results recorded there, and the private operations checkout is missing. Nothing was changed."
  local entry row lead value missing=0
  for entry in "${LAUNCH_LOG_ROWS[@]}"; do
    row="${entry%|*}"
    lead="${entry##*|}"
    if ! value="$(log_value "$row")"; then
      cr_error "the cutover log's T-0 section has no row \"${row}\""
      missing=1
      continue
    fi
    if [[ "${value,,}" != "${lead}"* ]]; then
      cr_error "the cutover log's row \"${row}\" reads \"${value:-<empty>}\"; launch waits until it records ${lead}"
      missing=1
      continue
    fi
    echo "  cutover log: ${row}: ${value}"
  done
  if (( missing )); then
    cr_unproved "the launch apply: the cutover-day mail results are not all recorded as passed"
    cr_finish
  fi
  cr_proved "the cutover-day mail results recorded as passed in the cutover log, the admin@ receive-and-reply test among them"
}

# Reads a saved plan as Terraform's JSON plan representation and prints one
# line per way it differs from the launch apply; nothing printed means the plan
# is exactly the launch. Destroyed: only legacy mirror records, the preview
# records and the Workspace g entries, and every one of those the state holds.
# Created: exactly the cutover-window alarms the notice keeps absent, the
# zero-logins watch only when it was armed. Updated in place: allowed (the
# notice function and the addresses that follow the base address). And every
# name the values file mirrors (mirror_names) leaves the zone in this plan,
# unless what keeps it is a Workspace map entry, which is IFPA's and stays, or
# it is one of the legacy webmaster's retained names, whose mirror records the
# plan must keep: the one check that catches a mirrored name still held by a
# keyed record outside the launch's delete set. On a re-run that finishes a
# launch whose apply stopped part way, an alarm the state already holds counts
# as created, and a replacement of a tainted object counts as a create, by the
# rule above PLAN_PRELUDE.
launch_plan_problems() {
  jq -r --argjson login "$1" --argjson names "$2" --argjson ret "${3:-[]}" '
    def may_go: test("^aws_route53_record\\.(legacy_mirror_(a|cname|mx|txt)\\[\"[^\"]+\"\\]|preview_(a|aaaa)\\[0\\]|workspace_(mx|txt|cname)\\[\"g\"\\])$");
    def kept: . as $a | test("^aws_route53_record\\.legacy_mirror_(a|cname|mx|txt)\\[") and any($ret[]; . as $n | $a | endswith("[\"" + $n + "\"]"));
    '"${TAINTED_AS_CREATE}"'
    (["aws_route53_health_check.site_ready[0]",
      "aws_cloudwatch_metric_alarm.site_unavailable[0]",
      "aws_cloudwatch_metric_alarm.cloudfront_5xx[0]"]
      + (if $login then ["aws_cloudwatch_metric_alarm.cutover_zero_logins[0]"] else [] end)) as $want
    | [.resource_changes[]? | select(.mode == "managed")
        | {a: .address, x: tainted_as_create}] as $ch
    | ($ch | map(select(.x == "delete") | .a)) as $del
    | ($ch | map(select(.x == "create") | .a)) as $cre
    | [.prior_state.values.root_module? // {} | .. | objects
        | select(has("address") and (.mode? == "managed")) | .address] as $prior
    | (if .prior_state == null then "the plan carries no prior state, so what the zone holds cannot be checked" else empty end),
      ($ch[] | select(.x != "no-op" and .x != "read" and .x != "delete" and .x != "create" and .x != "update")
        | "would \(.x) \(.a)"),
      ($del[] | select(may_go | not) | "would destroy \(.)"),
      ($del[] | select(kept) | "would destroy \(.), a name kept for the legacy webmaster"),
      ($cre[] | select(IN($want[]) | not) | "would create \(.)"),
      ($want[] | select(IN($cre[]) | not) | select(IN($prior[]) | not) | "does not create \(.)"),
      ($prior[] | select(may_go) | select(kept | not) | select(IN($del[]) | not) | "leaves \(.) in place"),
      ($names[] | select(IN($ret[]) | not) as $l
        | [$prior[] | select(endswith("[\"" + $l + "\"]")) | select(IN($del[]) | not)
            | select(test("^aws_route53_record\\.workspace_") | not)]
        | select(length > 0)
        | "the values file mirrors \($l), which stays served by \(join(", "))")
  '
}

# One line per name the values file mirrors: kept for the legacy webmaster
# until its end date, removed by this plan, kept by a Workspace map entry, or
# held by no per-name Terraform record (removed at an earlier apply, as the
# record switch removes the names riding the apex and www). Printed for the
# cutover log's removal-set row.
launch_removal_report() {
  jq -r --argjson names "$1" --argjson ret "${2:-[]}" --arg until "${3:-}" '
    [.resource_changes[]? | select(.change.actions == ["delete"]) | .address] as $del
    | [.prior_state.values.root_module? // {} | .. | objects
        | select(has("address") and (.mode? == "managed")) | .address] as $prior
    | $names[] as $l
    | [$prior[] | select(endswith("[\"" + $l + "\"]"))] as $held
    | if ($l | IN($ret[])) then "  \($l): kept until \($until) for the legacy webmaster"
      elif ($held | length) == 0 then "  \($l): no per-name record in Terraform (removed by an earlier apply)"
      elif ([$held[] | select(IN($del[]))] | length) == ($held | length) then "  \($l): removed by this plan"
      elif ([$held[] | select(IN($del[]) | not) | select(test("^aws_route53_record\\.workspace_"))] | length) > 0
        and ([$held[] | select(IN($del[]))] | length) > 0 then "  \($l): partly removed; its Workspace entry stays"
      else "  \($l): kept by its Workspace entry" end
  '
}

# mirror_names <values file>: the names the values file mirrors into the zone,
# as a JSON array of relative labels, lower-cased and sorted: the keys of the
# four legacy_mirror_* maps and of legacy_apex_cname_records. Route 53 serves
# exactly these until launch, so they are the removal set the launch plan is
# held to and the names the record switch must take off the apex and www. The
# launch and switch writes leave these maps as they are, so a re-run after a
# write reads the same set.
MIRROR_MAPS=(legacy_mirror_a_records legacy_mirror_cname_records legacy_mirror_mx_records
             legacy_mirror_txt_records legacy_apex_cname_records)
mirror_names() {
  local m
  for m in "${MIRROR_MAPS[@]}"; do
    map_keys "$m" "$1"
  done | tr '[:upper:]' '[:lower:]' | LC_ALL=C sort -u | jq -R . | jq -cs 'map(select(. != ""))'
}

# Plans with the given extra arguments into a private saved plan and checks it.
# The saved plan can hold secrets, so it lives in a mode-700 directory removed
# on every exit, and only addresses and actions are read out of it.
check_launch_plan() {
  local login="$1"; shift
  local plan_file="${LAUNCH_TMP}/launch.tfplan" json problems
  plan_tree -lock=false -out="$plan_file" "$@"
  case "$PLAN_RC" in
    2) ;;
    0)
      cr_error "the launch plan shows no changes, so it is not the launch apply; nothing was applied"
      cr_unproved "the launch apply: terraform planned nothing to change"
      cr_finish
      ;;
    *)
      cr_error "the read-only launch plan of production failed (exit ${PLAN_RC}); the values file is unchanged and nothing was applied"
      cr_unproved "the launch apply: terraform could not plan it"
      cr_finish
      ;;
  esac
  json="$("$TF_BIN" -chdir="$TF_DIR" show -json "$plan_file" 2>/dev/null)" \
    || cr_die "terraform show -json of the launch plan failed; the values file is unchanged and nothing was applied."
  problems="$(launch_plan_problems "$login" "$MIRROR_JSON" "$RETAINED_JSON" <<<"$json")" \
    || cr_die "the launch plan could not be read as Terraform's JSON plan; the values file is unchanged and nothing was applied."
  if [[ -n "$problems" ]]; then
    local p
    while IFS= read -r p; do cr_error "launch plan: ${p}"; done <<<"$problems"
    cr_unproved "the launch apply: the plan is not exactly the launch, so nothing was written or applied"
    cr_finish
  fi
  echo "The launch plan is exactly the launch: it destroys $(jq '[.resource_changes[]? | select(.change.actions == ["delete"])] | length' <<<"$json") records, creates the cutover-window alarms, and updates $(jq '[.resource_changes[]? | select(.change.actions == ["update"])] | length' <<<"$json") resources in place:"
  jq -r '.resource_changes[]? | select(.change.actions == ["update"]) | "  updated in place: \(.address)"' <<<"$json"
  jq -r "${TAINTED_AS_CREATE}"'.resource_changes[]? | select(.mode == "managed")
    | select((.change.actions | join(",")) != "create" and tainted_as_create == "create")
    | "  replaced, left tainted by an earlier apply: \(.address)"' <<<"$json"
  echo "The values file's mirrored names against the plan, for the cutover log's removal-set row:"
  launch_removal_report "$MIRROR_JSON" "$RETAINED_JSON" "$RETAINED_UNTIL" <<<"$json"
}

# The reverse lookups of the legacy webmaster's addresses, read before the
# launch apply removes the names that point at them. Recorded, never a stop: a
# footbag.org answer is his to fix, and launch does not wait on it.
launch_reverse_lookups() {
  local ip out rc
  echo "Reverse lookups of the legacy addresses, for the cutover log's launch section:"
  for ip in 74.50.54.203 173.8.190.53 173.8.190.59 173.8.190.60; do
    rc=0
    out="$("$DIG_BIN" +short -x "$ip" 2>&1)" || rc=$?
    if [[ "$rc" != 0 ]]; then
      cr_warn "dig -x ${ip} failed (exit ${rc}): ${out}; record its reverse lookup in the cutover log by hand"
      continue
    fi
    echo "  ${ip} -> ${out:-<no PTR record>}"
  done
}

# The launch runs as a function, called once the helpers it shares with the
# later stages are defined below.
launch_stage() {
  command -v jq >/dev/null || cr_die "jq is not installed; the launch plan cannot be checked without it. Nothing was changed."
  LAUNCH_TMP="$(mktemp -d)"
  chmod 700 "$LAUNCH_TMP"
  cr_cleanup rm -rf "$LAUNCH_TMP"
  MIRROR_JSON="$(mirror_names "$TFVARS_PATH")"
  [[ "$MIRROR_JSON" != '[]' ]] \
    || cr_die "the values file's mirror maps (${MIRROR_MAPS[*]}) name no legacy name, so the launch has no removal set to check its plan against. Nothing was changed."
  echo "  mirrored names: $(jq -r 'length' <<<"$MIRROR_JSON"), from the values file's mirror maps"

  CUR_NOTICE="$(read_bool enable_cutover_notice "$TFVARS_PATH")"
  CUR_PREVIEW="$(read_bool enable_preview_record "$TFVARS_PATH")"
  CUR_MIRROR="$(read_bool enable_legacy_mirror_records "$TFVARS_PATH")"
  CUR_ALIAS="$(read_bool enable_apex_alias_records "$TFVARS_PATH")"
  CUR_MAIL="$(read_bool ses_enable_mail_records "$TFVARS_PATH")"
  CUR_LOGIN="$(read_bool enable_cutover_login_alarm "$TFVARS_PATH")"
  G_LEFT=""
  for m in workspace_mx_records workspace_txt_records workspace_cname_records; do
    if grep -qx 'g' <<<"$(map_keys "$m" "$TFVARS_PATH")"; then G_LEFT="${G_LEFT} ${m}"; fi
  done
  echo "  enable_cutover_notice:        ${CUR_NOTICE:-<absent>}"
  echo "  enable_preview_record:        ${CUR_PREVIEW:-<absent>}"
  echo "  enable_legacy_mirror_records: ${CUR_MIRROR:-<absent>}"
  echo "  Workspace g entries in:      ${G_LEFT:- none}"
  echo "  enable_apex_alias_records:    ${CUR_ALIAS:-<absent>}"
  echo "  ses_enable_mail_records:      ${CUR_MAIL:-<absent>}"
  echo "  enable_cutover_login_alarm:   ${CUR_LOGIN:-<absent; default false>}"
  echo ""

  for f in enable_cutover_notice enable_preview_record enable_legacy_mirror_records; do
    [[ -n "$(read_bool "$f" "$TFVARS_PATH")" ]] \
      || cr_die "${f} is not set in the production values file; the launch changes only settings the file already carries. Nothing was changed."
  done
  # The apex and www have pointed at the platform since the record switch, and
  # the mail records must be on before the mirror goes: clearing the mirrored
  # names with them off deletes the apex mail records and sender policy.
  [[ "$CUR_ALIAS" == true ]] \
    || cr_die "enable_apex_alias_records is not true: the record switch has not moved the apex and www to the platform, so this is not the launch window. Nothing was changed."
  [[ "$CUR_MAIL" == true ]] \
    || cr_die "ses_enable_mail_records is not true: the cutover-day mail apply has not landed, and removing the legacy mirror without it deletes the apex mail records. Nothing was changed."
  # The ifpa list domain's mail records move from the mirror maps to the
  # Workspace maps before launch; left in the mirror, the launch removes them.
  for m in legacy_mirror_mx_records legacy_mirror_txt_records; do
    if grep -qx 'ifpa' <<<"$(map_keys "$m" "$TFVARS_PATH")"; then
      cr_die "${m} still carries ifpa: the ifpa mail records have not moved to the Workspace maps, and the launch would delete them. Nothing was changed."
    fi
  done
  load_retained
  # The launch removes every mirrored name the list does not keep, so a file
  # that never set the list would take the kept names with it, in silence.
  (( RETAINED_SET )) \
    || cr_die "legacy_retained_names is not set, so the launch would delete every name IFPA agreed to keep for the legacy webmaster. Run scripts/production-cutover.sh --target production --stage retained-names first; an empty list, legacy_retained_names = [], keeps none. Nothing was changed."
  require_retained_sound
  [[ "$CUR_LOGIN" == true || "$CUR_LOGIN" == false || -z "$CUR_LOGIN" ]] \
    || cr_die "enable_cutover_login_alarm reads '${CUR_LOGIN}', neither true nor false. Nothing was changed."
  LOGIN_ARMED=false
  [[ "$CUR_LOGIN" == true ]] && LOGIN_ARMED=true

  RESUME=0
  if [[ "$CUR_NOTICE" == true ]]; then
    :
  elif [[ "$CUR_NOTICE" == false && "$CUR_PREVIEW" == false && "$CUR_MIRROR" == false && -z "$G_LEFT" ]]; then
    RESUME=1
    echo "The values file already holds the launch settings."
  else
    cr_die "the launch settings are half set (the notice is off but the preview, the mirror or a g entry remains); this is neither the launch window nor a finished launch write. Nothing was changed."
  fi

  # The base address comes first: published as www while the notice is up, put
  # on the host by a code-only deploy, and proved served before the notice
  # lifts, so www accepts form posts from the moment it serves the platform.
  CUR_LWWW="$(read_bool launch_www_base_address "$TFVARS_PATH")"
  CUR_LWWW="${CUR_LWWW:-false}"
  [[ "$CUR_LWWW" == true || "$CUR_LWWW" == false ]] \
    || cr_die "launch_www_base_address reads '${CUR_LWWW}', neither true nor false. Nothing was changed."
  echo "  launch_www_base_address:      ${CUR_LWWW}"
  if (( RESUME )) && [[ "$CUR_LWWW" == true ]]; then
    cr_die "the notice is lifted but launch_www_base_address is still on; the launch write sets both together, so this is not a launch the stage made. Nothing was changed."
  fi
  if (( ! RESUME )) && [[ "$CUR_LWWW" == false ]]; then
    launch_base_address_run
  fi
  if (( ! RESUME )); then
    if (( ! DRY_RUN )); then
      # A first run whose write landed but whose apply did not is finished
      # here, and stops for the deploy.
      plan_tree -lock=false
      case "$PLAN_RC" in
        0) ;;
        2)
          if pending_is_base_address; then
            RESUME=1
            launch_base_address_run
          fi
          grep -E '^Plan: ' <<<"$PLAN_OUT" || [[ $? == 1 ]]
          cr_error "other changes are pending in the production tree besides the launch; apply them first with scripts/terraform-apply.sh --target production, then re-run. The values file is unchanged and nothing was applied"
          cr_unproved "the launch apply: refused with other changes pending"
          cr_finish
          ;;
        *)
          cr_error "the read-only plan of production failed (exit ${PLAN_RC}); nothing was applied"
          cr_unproved "the launch apply: the state could not be read"
          cr_finish
          ;;
      esac
    fi
  fi
  # Only now, past the base-address run: that run leaves the notice up, so it
  # may go ahead while the mail tests are still running. Everything below opens
  # the site.
  launch_log_gate
  if (( ! RESUME )); then
    require_host_on_www
  fi

  if (( DRY_RUN )); then
    if (( RESUME )); then
      echo "The values file would not be changed; the launch apply would be planned, checked and applied if still pending."
    else
      echo "Would set enable_cutover_notice, enable_preview_record, enable_legacy_mirror_records and"
      echo "launch_www_base_address to false and remove the g entry from each Workspace map, then plan, check, apply."
      [[ -z "$RETAINED" ]] || echo "The legacy webmaster's names would be kept until ${RETAINED_UNTIL}: $(paste -sd ' ' <<<"$RETAINED")."
    fi
    cr_unproved "anything beyond the preconditions: a dry run changes and checks nothing else"
    cr_finish
  fi

  if (( RESUME )); then
    echo "Planning production read-only to see whether the state holds the launch."
    plan_tree -lock=false
    case "$PLAN_RC" in
      0)
        cr_proved "the launch apply is already in production: the values file holds it and the tree plans clean"
        cr_unproved "the base-address deploy, the launch checks and the mail resume, which follow as their own steps"
        cr_finish
        ;;
      2) echo "Changes are pending; checking that they are exactly the launch." ;;
      *)
        cr_error "the read-only plan of production failed (exit ${PLAN_RC}); nothing was applied"
        cr_unproved "the launch apply: the state could not be read"
        cr_finish
        ;;
    esac
    check_launch_plan "$LOGIN_ARMED"
  else
    echo "Planning production read-only at its current values, so the apply carries only the launch."
    plan_tree -lock=false
    case "$PLAN_RC" in
      0) echo "Nothing else is pending." ;;
      2)
        grep -E '^Plan: ' <<<"$PLAN_OUT" || [[ $? == 1 ]]
        cr_error "other changes are pending in the production tree besides the launch; apply them first with scripts/terraform-apply.sh --target production, then re-run. The values file is unchanged and nothing was applied"
        cr_unproved "the launch apply: refused with other changes pending"
        cr_finish
        ;;
      *)
        cr_error "the read-only plan of production at its current values failed (exit ${PLAN_RC}); the values file is unchanged and nothing was applied"
        cr_unproved "the launch apply: terraform could not plan the current values"
        cr_finish
        ;;
    esac

    launch_reverse_lookups
    echo ""

    # The new file: the g entries dropped and each flag set false once, where
    # its first assignment stood. Every other line, comments included, is kept.
    DROPPED="$(drop_workspace_entries "$TFVARS_PATH" '^g$')" \
      || cr_die "a Workspace map or its g entry in the values file never closes, so the g entries cannot be removed safely; the values file is unchanged."
    NEW_CONTENT="$(printf '%s\n' "$DROPPED" | awk '
      match($0, /^[ \t]*(enable_cutover_notice|enable_preview_record|enable_legacy_mirror_records|launch_www_base_address)[ \t]*=/) {
        n = $0; sub(/^[ \t]*/, "", n); sub(/[ \t]*=.*/, "", n)
        if (!(n in seen)) { seen[n] = 1; print n " = false" }
        next
      }
      { print }
    ')"
    # The rewrite must change nothing but the launch settings: a rewrite that
    # lost a line would be written over the only copy outside the vault. Judged
    # by a plain line diff, independent of the functions that made it: every
    # line removed is a launch flag or part of a g entry, and every line added
    # is a launch flag set false.
    rewrite_ok=1
    DIFF_RC=0
    DIFF_OUT="$(diff "$TFVARS_PATH" <(printf '%s\n' "$NEW_CONTENT"))" || DIFF_RC=$?
    (( DIFF_RC <= 1 )) || cr_die "the rewrite of the launch settings could not be compared with the values file (diff exit ${DIFF_RC}); the values file is unchanged."
    REMOVED="$(sed -n 's/^< //p' <<<"$DIFF_OUT")"
    ADDED="$(sed -n 's/^> //p' <<<"$DIFF_OUT")"
    BAD_REMOVED="$(grep -vE "${LAUNCH_FLAG_PATTERN}|^[[:space:]]*\"g\"[[:space:]]*=|^[[:space:]]*\"[^\"]*\",?[[:space:]]*\$|^[[:space:]]*\],?[[:space:]]*\$|^\$" <<<"$REMOVED" || [[ $? == 1 ]])"
    BAD_ADDED="$(grep -vxE '(enable_cutover_notice|enable_preview_record|enable_legacy_mirror_records|launch_www_base_address) = false|' <<<"$ADDED" || [[ $? == 1 ]])"
    [[ -z "$BAD_REMOVED" && -z "$BAD_ADDED" ]] || rewrite_ok=0
    for f in enable_cutover_notice enable_preview_record enable_legacy_mirror_records launch_www_base_address; do
      [[ "$(read_bool "$f" <(printf '%s\n' "$NEW_CONTENT"))" == false ]] || rewrite_ok=0
      [[ "$(grep -cE "^[[:space:]]*${f}[[:space:]]*=" <<<"$NEW_CONTENT")" == 1 ]] || rewrite_ok=0
    done
    for m in workspace_mx_records workspace_txt_records workspace_cname_records; do
      if grep -qx 'g' <<<"$(map_keys "$m" <(printf '%s\n' "$NEW_CONTENT"))"; then rewrite_ok=0; fi
    done
    (( rewrite_ok )) || cr_die "the rewrite of the launch settings did not come out as exactly those settings changed; the values file is unchanged."

    # Planned with the new values before the file is touched. The override
    # carries only the launch settings: the four flags and the Workspace maps,
    # which hold DNS values and no operator address.
    OVERRIDE="${LAUNCH_TMP}/launch-override.tfvars"
    {
      printf '%s\n' "enable_cutover_notice = false" "enable_preview_record = false" "enable_legacy_mirror_records = false" "launch_www_base_address = false"
      for m in workspace_mx_records workspace_txt_records workspace_cname_records; do
        map_block "$m" <(printf '%s\n' "$NEW_CONTENT")
      done
    } > "$OVERRIDE"
    echo "Planning production read-only with the launch settings before writing anything."
    check_launch_plan "$LOGIN_ARMED" -var-file="$OVERRIDE"
    echo ""

    # Only the launch settings' own lines, before and after: a full diff would
    # print neighbouring lines, and those are operator addresses.
    echo "Values-file change in ${TFVARS_PATH} (the launch settings only):"
    {
      grep -E "$LAUNCH_FLAG_PATTERN" "$TFVARS_PATH" | sed 's/^/-/' || [[ $? == 1 ]]
      diff <(grep -vE "$LAUNCH_FLAG_PATTERN" "$TFVARS_PATH") \
           <(grep -vE "$LAUNCH_FLAG_PATTERN" <<<"$NEW_CONTENT") \
        | sed -n 's/^< /-/p' || [[ $? == 1 ]]
      printf '%s\n' "+enable_cutover_notice = false" "+enable_preview_record = false" "+enable_legacy_mirror_records = false" "+launch_www_base_address = false"
    } | tfvars_mask /dev/stdin
    echo ""
    echo "This is the launch: the notice lifts, member sign-in opens to the public, and the"
    if [[ -n "$RETAINED" ]]; then
      echo "preview and every legacy name are removed, with no rollback to the legacy site, except"
      echo "the legacy webmaster's names kept until ${RETAINED_UNTIL}: $(paste -sd ' ' <<<"$RETAINED")."
    else
      echo "preview and every legacy name are removed, with no rollback to the legacy site."
    fi
    echo "Type APPLY to write this to the values file and apply production."
    if ! confirm_from_tty "Type APPLY to continue: " "APPLY"; then
      cr_die "Aborted: the values file is unchanged and nothing was applied."
    fi
    # Replaced atomically: the new file lands whole or not at all, and the link into the private checkout is kept.
    printf '%s\n' "$NEW_CONTENT" | tfvars_replace "$TFVARS_PATH"
    for f in enable_cutover_notice enable_preview_record enable_legacy_mirror_records launch_www_base_address; do
      [[ "$(read_bool "$f" "$TFVARS_PATH")" == false ]] \
        || cr_die "${f} did not read back as false from ${TFVARS_PATH}; nothing was applied."
    done
    echo "  The launch settings are written and read back."
    echo ""
  fi

  echo "== applying production =="
  # Run directly rather than through cr_run: on production it asks for a typed
  # APPLY on the terminal.
  if ! bash "$APPLY_CMD" --target "$TARGET"; then
    cr_error "the values file holds the launch settings but the production apply did not land; re-run this command to finish it"
    cr_unproved "the launch apply: the apply failed"
    cr_finish
  fi
  plan_tree -lock=false
  if [[ "$PLAN_RC" != 0 ]]; then
    cr_error "after the apply, production still plans changes (exit ${PLAN_RC}); re-run this command to finish the launch apply"
    cr_unproved "the launch apply: the state does not yet hold it"
    cr_finish
  fi
  cr_proved "the launch apply in production: applied through scripts/terraform-apply.sh, and the tree plans clean"
  cr_unproved "what is served: the launch checks (verify-cutover-notice.sh --front-door --expect-live, verify-host-env.sh and the survivor lookups) and the mail resume follow as their own steps"
  cr_finish
}

# ── Shared by the record switch and the notice raise ─────────────────────────

# The values file with each named setting assigned once, where its first
# assignment stood, and any later assignment of it dropped; every other line,
# comments included, kept as written. A setting the file does not carry is
# added at its end, in the order given: every setting a stage writes is one
# Terraform declares with a default, so the added line states what the file
# meant by leaving it out, and then changes it. Arguments: the file, then
# name=value pairs, no value holding a space.
rewrite_assignments() {
  local file="$1"; shift
  awk -v pairs="$*" '
    BEGIN {
      n = split(pairs, p, " ")
      for (i = 1; i <= n; i++) { k = p[i]; sub(/=.*/, "", k); v = p[i]; sub(/^[^=]*=/, "", v); want[k] = v; order[i] = k }
    }
    /^[ \t]*[a-z_]+[ \t]*=/ {
      name = $0; sub(/^[ \t]*/, "", name); sub(/[ \t]*=.*/, "", name)
      if (name in want) { if (!(name in seen)) { seen[name] = 1; print name " = " want[name] }; next }
    }
    { print }
    END { for (i = 1; i <= n; i++) if (!(order[i] in seen)) print order[i] " = " want[order[i]] }
  ' "$file"
}


# A saved plan's changes and prior state as the plan checks below read them.
# Each check prints one line per way the plan differs from its stage; nothing
# printed means the plan is exactly the stage. Updates in place are allowed
# and listed, as in the launch. A tainted object's replacement counts as a
# create (TAINTED_AS_CREATE).
PLAN_PRELUDE="
  ${TAINTED_AS_CREATE}"'
  [.resource_changes[]? | select(.mode == "managed")
    | {a: .address, x: tainted_as_create}] as $ch
  | ($ch | map(select(.x == "delete") | .a)) as $del
  | ($ch | map(select(.x == "create") | .a)) as $cre
  | ($ch | map(select(.x == "update") | .a)) as $upd
  | [.prior_state.values.root_module? // {} | .. | objects
      | select(has("address") and (.mode? == "managed")) | .address] as $prior
  | (if .prior_state == null then "the plan carries no prior state, so what the zone holds cannot be checked" else empty end),
    ($ch[] | select(.x != "no-op" and .x != "read" and .x != "delete" and .x != "create" and .x != "update")
      | "would \(.x) \(.a)"),'

# The record switch: destroyed, only the CNAMEs riding the apex and www, every
# one the state holds and each legacy_apex_cname_records lists; created, only
# the IPv6 pair the alias brings (already held counts, on a resume); and, on a
# fresh write, the apex and www records switched in place.
record_switch_plan_problems() {
  jq -r --argjson fresh "$1" --argjson riding "$2" "
    def may_go: test(\"^aws_route53_record\\\\.legacy_apex_cnames\\\\[\\\"[^\\\"]+\\\"\\\\]\$\");
    ${PLAN_PRELUDE}"'
      ($del[] | select(may_go | not) | "would destroy \(.)"),
      ($prior[] | select(may_go) | select(IN($del[]) | not) | "leaves \(.) in place"),
      ($riding[] as $l | "aws_route53_record.legacy_apex_cnames[\"" + $l + "\"]"
        | select(IN($del[]) | not) | select($fresh or IN($prior[]))
        | "does not remove \($l), which legacy_apex_cname_records lists riding the apex or www"),
      ($cre[] | select(IN("aws_route53_record.apex_aaaa[0]", "aws_route53_record.www_aaaa[0]") | not) | "would create \(.)"),
      ("aws_route53_record.apex_aaaa[0]", "aws_route53_record.www_aaaa[0]"
        | select(IN($cre[]) | not) | select(IN($prior[]) | not) | "does not create \(.)"),
      (if $fresh then ("aws_route53_record.apex_a[0]", "aws_route53_record.www[0]"
        | select(IN($upd[]) | not) | "does not switch \(.) to the platform") else empty end)
  '
}

# The notice raise: destroyed, only the cutover-window alarms the notice keeps
# absent, every one the state holds; created, only the preview pair (already
# held counts, on a resume); and, on a fresh write, the edge function changed
# to compile the notice in.
notice_raise_plan_problems() {
  jq -r --argjson fresh "$1" "
    def window_alarm: IN(\"aws_route53_health_check.site_ready[0]\", \"aws_cloudwatch_metric_alarm.site_unavailable[0]\",
      \"aws_cloudwatch_metric_alarm.cloudfront_5xx[0]\", \"aws_cloudwatch_metric_alarm.cutover_zero_logins[0]\");
    ${PLAN_PRELUDE}"'
      ($del[] | select(window_alarm | not) | "would destroy \(.)"),
      ($prior[] | select(window_alarm) | select(IN($del[]) | not) | "leaves \(.) in place"),
      ($cre[] | select(IN("aws_route53_record.preview_a[0]", "aws_route53_record.preview_aaaa[0]") | not) | "would create \(.)"),
      ("aws_route53_record.preview_a[0]", "aws_route53_record.preview_aaaa[0]"
        | select(IN($cre[]) | not) | select(IN($prior[]) | not) | "does not create \(.)"),
      (if $fresh then ("aws_cloudfront_function.apex_redirect[0]"
        | select(IN($upd[]) | not) | "does not change \(.), so the notice would not be compiled in") else empty end)
  '
}

# Plans with the given extra arguments into a private saved plan and checks it
# with the stage's check. The saved plan can hold secrets, so it lives in a
# mode-700 directory removed on every exit, and only addresses and actions are
# read out of it. Arguments: the stage's name for the report, the check
# function and its arguments, "--", then the plan's extra arguments.
check_stage_plan() {
  local what="$1"; shift
  local check=()
  while [[ "$1" != -- ]]; do check+=("$1"); shift; done
  shift
  local plan_file="${STAGE_TMP}/stage.tfplan" json problems p
  plan_tree -lock=false -out="$plan_file" "$@"
  case "$PLAN_RC" in
    2) ;;
    0)
      cr_error "the ${STAGE} plan shows no changes, so it is not the ${what}; nothing was applied"
      cr_unproved "the ${what}: terraform planned nothing to change"
      cr_finish
      ;;
    *)
      cr_error "the read-only ${STAGE} plan of production failed (exit ${PLAN_RC}); the values file is unchanged and nothing was applied"
      cr_unproved "the ${what}: terraform could not plan it"
      cr_finish
      ;;
  esac
  json="$("$TF_BIN" -chdir="$TF_DIR" show -json "$plan_file" 2>/dev/null)" \
    || cr_die "terraform show -json of the ${STAGE} plan failed; the values file is unchanged and nothing was applied."
  problems="$("${check[@]}" <<<"$json")" \
    || cr_die "the ${STAGE} plan could not be read as Terraform's JSON plan; the values file is unchanged and nothing was applied."
  if [[ -n "$problems" ]]; then
    while IFS= read -r p; do cr_error "${STAGE} plan: ${p}"; done <<<"$problems"
    cr_unproved "the ${what}: the plan is not exactly the ${what}, so nothing was written or applied"
    cr_finish
  fi
  echo "The ${STAGE} plan is exactly the ${what}:"
  jq -r "${TAINTED_AS_CREATE}"'
    .resource_changes[]? | select(.mode == "managed")
    | (.change.actions | join(",")) as $raw | tainted_as_create as $x
    | if $x == "delete" then "  removed by this plan: \(.address)"
      elif $x == "create" and $raw != "create" then "  replaced, left tainted by an earlier apply: \(.address)"
      elif $x == "create" then "  created by this plan: \(.address)"
      elif $x == "update" then "  updated in place: \(.address)"
      else empty end' <<<"$json"
}

# A check a stage runs once the state holds its settings, before the run is
# reported proved: a function name, or empty for none.
STAGE_AFTER_APPLY=""

# The shared run of a two-or-three-setting stage once its preconditions hold:
# resume or a fresh write, the typed APPLY, the read-back, the apply, and the
# clean plan after it. Arguments: the stage's name for the report, the
# sentence stating what the apply does, the next steps that follow it, the
# fresh-write check (its function and arguments), "--", the resume check,
# "--", then the name=value pairs to write.
run_settings_stage() {
  local what="$1" consequence="$2" next="$3"; shift 3
  local fresh_check=() resume_check=()
  while [[ "$1" != -- ]]; do fresh_check+=("$1"); shift; done
  shift
  while [[ "$1" != -- ]]; do resume_check+=("$1"); shift; done
  shift
  local pairs=("$@") pair names_pattern=""
  for pair in "${pairs[@]}"; do names_pattern="${names_pattern:+${names_pattern}|}${pair%%=*}"; done

  if (( RESUME )); then
    echo "Planning production read-only to see whether the state holds the ${what}."
    plan_tree -lock=false
    case "$PLAN_RC" in
      0)
        [[ -z "$STAGE_AFTER_APPLY" ]] || "$STAGE_AFTER_APPLY"
        cr_proved "the ${what} is already in production: the values file holds it and the tree plans clean"
        cr_unproved "${next}"
        cr_finish
        ;;
      2) echo "Changes are pending; checking that they are exactly the ${what}." ;;
      *)
        cr_error "the read-only plan of production failed (exit ${PLAN_RC}); nothing was applied"
        cr_unproved "the ${what}: the state could not be read"
        cr_finish
        ;;
    esac
    check_stage_plan "$what" "${resume_check[@]}" --
  else
    echo "Planning production read-only at its current values, so the apply carries only the ${what}."
    plan_tree -lock=false
    case "$PLAN_RC" in
      0) echo "Nothing else is pending." ;;
      2)
        grep -E '^Plan: ' <<<"$PLAN_OUT" || [[ $? == 1 ]]
        cr_error "other changes are pending in the production tree besides the ${what}; apply them first with scripts/terraform-apply.sh --target production, then re-run. The values file is unchanged and nothing was applied"
        cr_unproved "the ${what}: refused with other changes pending"
        cr_finish
        ;;
      *)
        cr_error "the read-only plan of production at its current values failed (exit ${PLAN_RC}); the values file is unchanged and nothing was applied"
        cr_unproved "the ${what}: terraform could not plan the current values"
        cr_finish
        ;;
    esac

    NEW_CONTENT="$(rewrite_assignments "$TFVARS_PATH" "${pairs[@]}")"

    # Planned with the new values before the file is touched. The override
    # carries only this stage's settings, and none is an operator address.
    local override="${STAGE_TMP}/stage-override.tfvars"
    for pair in "${pairs[@]}"; do
      grep -qE "^[[:space:]]*${pair%%=*}[[:space:]]*=" <<<"$NEW_CONTENT" && printf '%s\n' "${pair%%=*} = ${pair#*=}"
    done > "$override"
    echo "Planning production read-only with the ${what} settings before writing anything."
    check_stage_plan "$what" "${fresh_check[@]}" -- -var-file="$override"
    echo ""

    # Only this stage's own lines, before and after: a full diff would print
    # neighbouring lines, and those are operator addresses.
    echo "Values-file change in ${TFVARS_PATH} (the ${what} settings only):"
    {
      grep -E "^[[:space:]]*(${names_pattern})[[:space:]]*=" "$TFVARS_PATH" | sed 's/^/-/' || [[ $? == 1 ]]
      grep -E "^[[:space:]]*(${names_pattern})[[:space:]]*=" <<<"$NEW_CONTENT" | sed 's/^/+/' || [[ $? == 1 ]]
    } | tfvars_mask /dev/stdin
    echo ""
    printf '%s\n' "$consequence"
    echo "Type APPLY to write this to the values file and apply production."
    if ! confirm_from_tty "Type APPLY to continue: " "APPLY"; then
      cr_die "Aborted: the values file is unchanged and nothing was applied."
    fi
    # Replaced atomically: the new file lands whole or not at all, and the link into the private checkout is kept.
    printf '%s\n' "$NEW_CONTENT" | tfvars_replace "$TFVARS_PATH"
    for pair in "${pairs[@]}"; do
      grep -qE "^[[:space:]]*${pair%%=*}[[:space:]]*=" <<<"$NEW_CONTENT" || continue
      [[ "$(grep -E "^[[:space:]]*${pair%%=*}[[:space:]]*=" "$TFVARS_PATH" | tail -n 1 | sed -E 's/^[^=]*=[[:space:]]*//')" == "${pair#*=}" ]] \
        || cr_die "${pair%%=*} did not read back as ${pair#*=} from ${TFVARS_PATH}; nothing was applied."
    done
    echo "  The ${what} settings are written and read back."
    echo ""
  fi

  echo "== applying production =="
  # Run directly rather than through cr_run: on production it asks for a typed
  # APPLY on the terminal.
  if ! bash "$APPLY_CMD" --target "$TARGET"; then
    cr_error "the values file holds the ${what} settings but the production apply did not land; re-run this command to finish it"
    cr_unproved "the ${what}: the apply failed"
    cr_finish
  fi
  plan_tree -lock=false
  if [[ "$PLAN_RC" != 0 ]]; then
    cr_error "after the apply, production still plans changes (exit ${PLAN_RC}); re-run this command to finish the ${what}"
    cr_unproved "the ${what}: the state does not yet hold it"
    cr_finish
  fi
  [[ -z "$STAGE_AFTER_APPLY" ]] || "$STAGE_AFTER_APPLY"
  cr_proved "the ${what} in production: applied through scripts/terraform-apply.sh, and the tree plans clean"
  cr_unproved "${next}"
  cr_finish
}

# A true/false setting the stage reads; it must be set in the file, since the
# stages change only settings the file already carries.
require_set() {
  [[ -n "$(read_bool "$1" "$TFVARS_PATH")" ]] \
    || cr_die "$1 is not set in the production values file; the ${STAGE} stage changes and checks only settings the file already carries. Nothing was changed."
}
require_true() {
  [[ "$(read_bool "$1" "$TFVARS_PATH")" == true ]] \
    || cr_die "$1 is not true: $2. Nothing was changed."
}
refuse_rehearsal() {
  [[ "$(read_bool rehearse_launch_base_address "$TFVARS_PATH")" != true ]] \
    || cr_die "rehearse_launch_base_address is on: the launch rehearsal is in progress, and its return comes first. Nothing was changed."
}
refuse_launch_base_address() {
  [[ "$(read_bool launch_www_base_address "$TFVARS_PATH")" != true ]] \
    || cr_die "launch_www_base_address is on: the launch's first run has published www as the base address, and the launch's second run comes next. Nothing was changed."
}

# ── Shared by the pass-2 stages and the launch ───────────────────────────────

# The true/false settings a stage reads, into FLAG[name], each printed. A
# setting the file leaves out reads false, the default every one of them is
# declared with, as Terraform reads it; anything else that is not true or
# false is refused.
declare -A FLAG=()
load_flags() {
  local name v
  for name in "$@"; do
    v="$(read_bool "$name" "$TFVARS_PATH")"
    if [[ -z "$v" ]]; then
      FLAG[$name]=false
      echo "  ${name}: false (not set; the declared default)"
      continue
    fi
    [[ "$v" == true || "$v" == false ]] \
      || cr_die "${name} reads '${v}' in the production values file, neither true nor false. Nothing was changed."
    FLAG[$name]="$v"
    echo "  ${name}: ${v}"
  done
}

# Refuses unless every named setting reads the given value. Arguments: the
# value, the reason the stage needs it, then the settings.
require_flags() {
  local want="$1" why="$2" name; shift 2
  for name in "$@"; do
    [[ "${FLAG[$name]}" == "$want" ]] \
      || cr_die "${name} is ${FLAG[$name]}, not ${want}: ${why}. Nothing was changed."
  done
}

# The arguments as a JSON list of strings.
jlist() {
  if (( $# == 0 )); then echo '[]'; return; fi
  printf '%s\n' "$@" | jq -R . | jq -cs .
}

# The plan check the pass-2 stages share: one line per way the plan differs
# from the stage, nothing printed when it is exactly the stage. Arguments, each
# a JSON list of addresses: whether this is a fresh write (true or false),
# what it may create, what it must create (already held counts, on a resume),
# what it may destroy (every one of those the state holds must go), what a
# fresh write must update in place, and what it may update (null for anything,
# as in the launch).
set_plan_problems() {
  jq -r --argjson fresh "$1" --argjson mayc "$2" --argjson mustc "$3" \
        --argjson mayd "$4" --argjson mustu "$5" --argjson mayu "$6" "${PLAN_PRELUDE}"'
      ($cre[] | select(IN($mayc[]) | not) | "would create \(.)"),
      ($mustc[] | select(IN($cre[]) | not) | select(IN($prior[]) | not) | "does not create \(.)"),
      ($del[] | select(IN($mayd[]) | not) | "would destroy \(.)"),
      ($prior[] | select(IN($mayd[])) | select(IN($del[]) | not) | "leaves \(.) in place"),
      (if $fresh then ($mustu[] | select(IN($upd[]) | not) | "does not update \(.) in place") else empty end),
      (if $mayu == null then empty else ($upd[] | select(IN($mayu[]) | not) | "would update \(.)") end)
  '
}

# A Terraform output of the production tree into TF_OUT. Arguments: the
# output's flags and name, as terraform output takes them.
tf_out() {
  local rc=0
  TF_OUT="$("$TF_BIN" -chdir="$TF_DIR" output "$@" 2>/dev/null)" || rc=$?
  [[ "$rc" == 0 ]] \
    || cr_die "the read of terraform/${TARGET}'s ${*: -1} output failed (exit ${rc}); nothing was changed."
}

# The alarms the migration notice keeps absent, as Terraform addresses: the
# health check the site-unavailable alarm reads, that alarm, the edge 5xx
# alarm, and the zero-logins watch, which exists only once it is armed.
WINDOW_ALARMS=(
  "aws_route53_health_check.site_ready[0]"
  "aws_cloudwatch_metric_alarm.site_unavailable[0]"
  "aws_cloudwatch_metric_alarm.cloudfront_5xx[0]"
)
WINDOW_LOGIN_ALARM="aws_cloudwatch_metric_alarm.cutover_zero_logins[0]"
EDGE_FUNCTION="aws_cloudfront_function.apex_redirect[0]"
BASE_URL_PARAM="aws_ssm_parameter.app_public_base_url[0]"
# The address the deploys' smoke checks read. Its value is preview through the
# window, the rehearsal and its return, so those stages never change it; the
# first of their applies after the tree gained it creates it, which they allow.
SMOKE_URL_PARAM="aws_ssm_parameter.app_smoke_base_url[0]"

# The custom domain and the SES domain both wait on certificate or identity
# validation, so both wait 25 hours from the recorded convergence and on the
# delegation itself; why that long is in scripts/lib/delegation-converged.sh,
# which the sender move shares.
require_delegation_converged() {
  delegation_wait_over "$LOG_PATH" "the ${STAGE} stage" "${PRODUCTION_CUTOVER_NOW:-$(date -u +%s)}"
  tf_out -json route53_name_servers
  delegation_points_at_zone "the ${STAGE} stage" "$DIG_BIN" "$TF_OUT"
}

# The launch's second run lifts the notice only once the host builds against
# www. With www as its base address the platform marks itself indexable, so
# preview's robots.txt then allows crawling and names www's sitemap, which no
# other state of the host serves. Read over HTTPS, as any visitor reads it.
require_host_on_www() {
  local preview www body rc=0
  tf_out -raw preview_url
  preview="$TF_OUT"
  tf_out -raw platform_url
  www="$TF_OUT"
  [[ "$preview" =~ ^https://preview\. && "$www" =~ ^https://www\. ]] \
    || cr_die "the tree's preview_url ('${preview}') and platform_url ('${www}') are not the preview and www addresses, so the custom domain or the preview is off. Nothing was changed."
  body="$("$CURL_BIN" -sS --fail --max-time 20 "${preview}/robots.txt" 2>&1)" || rc=$?
  if [[ "$rc" != 0 ]]; then
    cr_error "could not read ${preview}/robots.txt (curl exit ${rc}: ${body})"
    cr_unproved "the launch apply: whether the host is on the www base address could not be read"
    cr_finish
  fi
  if grep -qx 'Allow: /' <<<"$body" && grep -qxF "Sitemap: ${www}/sitemap.xml" <<<"$body"; then
    cr_proved "the host is on the www base address: ${preview}/robots.txt allows crawling and names ${www}/sitemap.xml"
    return 0
  fi
  cr_error "${preview}/robots.txt does not yet allow crawling with ${www}/sitemap.xml, so the host is not on the www base address"
  cr_unproved "the launch apply: run the code-only deploy (./deploy_to_aws.sh --target production), which syncs the www base address onto the host, then run this command again"
  cr_finish
}

# Whether what the tree has pending is exactly the first run's change, the
# base address moved and nothing else: a first run whose write landed and
# whose apply did not. Read from a private saved plan, as every plan here is.
pending_is_base_address() {
  local plan_file="${LAUNCH_TMP}/pending.tfplan" json problems only_param
  only_param="$(jlist "$BASE_URL_PARAM")"
  plan_tree -lock=false -out="$plan_file"
  [[ "$PLAN_RC" == 2 ]] || return 1
  if ! json="$("$TF_BIN" -chdir="$TF_DIR" show -json "$plan_file" 2>/dev/null)"; then
    cr_error "terraform show -json of the pending plan failed, so whether it is the launch's first run is unknown"
    return 1
  fi
  if ! problems="$(set_plan_problems true "$(jlist "$SMOKE_URL_PARAM")" '[]' '[]' "$only_param" "$only_param" <<<"$json")"; then
    cr_error "the pending plan could not be read as Terraform's JSON plan"
    return 1
  fi
  [[ -z "$problems" ]]
}

# The launch's first run: www published as the base address while the notice
# stays up, and nothing else. It stops for the code-only deploy.
launch_base_address_run() {
  local only_param
  only_param="$(jlist "$BASE_URL_PARAM")"
  if (( DRY_RUN )); then
    echo "Would set launch_www_base_address to true, then plan, check, apply. The code-only deploy and"
    echo "this command again, which lifts the notice, follow."
    cr_unproved "anything beyond the preconditions: a dry run changes and checks nothing else"
    cr_finish
  fi
  STAGE_TMP="$LAUNCH_TMP"
  run_settings_stage "launch base address" \
    "This is the launch's first run: www becomes the base address the host is given, and the
notice stays up. From the code-only deploy that follows, the host builds every link and
mail against www and preview refuses form posts, so run the deploy and then this command
again, with nothing between." \
    "the code-only deploy (./deploy_to_aws.sh --target production), then this command again, which proves the host is on www and lifts the notice" \
    set_plan_problems true "$(jlist "$SMOKE_URL_PARAM")" '[]' '[]' "$only_param" "$only_param" -- \
    set_plan_problems false "$(jlist "$SMOKE_URL_PARAM")" '[]' '[]' "$only_param" "$only_param" -- \
    launch_www_base_address=true
}

# ── STAGE record-switch ──────────────────────────────────────────────────────

if [[ "$STAGE" == record-switch ]]; then
  command -v jq >/dev/null || cr_die "jq is not installed; the switch plan cannot be checked without it. Nothing was changed."
  STAGE_TMP="$(mktemp -d)"
  chmod 700 "$STAGE_TMP"
  cr_cleanup rm -rf "$STAGE_TMP"

  for f in enable_platform_custom_domain enable_preview_record enable_cutover_notice \
           enable_legacy_mirror_records enable_apex_alias_records enable_cutover_login_alarm; do
    echo "  ${f}: $(read_bool "$f" "$TFVARS_PATH")"
    require_set "$f"
  done
  CUR_URL="$(read_url "$TFVARS_PATH")"
  echo "  archive_platform_url: ${CUR_URL:-<empty or absent: www>}"
  echo ""
  require_true enable_platform_custom_domain "the custom domain is not on, so the apex would have no certificate to answer on"
  require_true enable_preview_record "preview is not published, so the operator would have no name reaching the platform behind the notice"
  require_true enable_cutover_notice "the migration notice is not up, so the switch would open the platform on www before launch"
  require_true enable_legacy_mirror_records "the legacy mirror is off, so this is not the zone the switch expects"
  refuse_rehearsal
  refuse_launch_base_address

  # The names riding the apex and www leave with the switch: the values file's
  # legacy_apex_cname_records, which the switch write leaves as it is, so a
  # re-run after the write reads the same list.
  RIDING="$(map_keys legacy_apex_cname_records "$TFVARS_PATH" | tr '[:upper:]' '[:lower:]' | LC_ALL=C sort -u)"
  echo "  riding the apex and www, from legacy_apex_cname_records: $(tr '\n' ' ' <<<"${RIDING:-none}")"
  RIDING_JSON="$(jq -R . <<<"$RIDING" | jq -cs 'map(select(. != ""))')"

  CUR_ALIAS="$(read_bool enable_apex_alias_records "$TFVARS_PATH")"
  CUR_LOGIN="$(read_bool enable_cutover_login_alarm "$TFVARS_PATH")"
  RESUME=0
  if [[ "$CUR_ALIAS" == false ]]; then
    :
  elif [[ "$CUR_ALIAS" == true && "$CUR_LOGIN" == true && -z "$CUR_URL" ]]; then
    RESUME=1
    echo "The values file already holds the record-switch settings."
  else
    cr_die "the record-switch settings are half set (the alias is '${CUR_ALIAS}' but the login watch reads '${CUR_LOGIN}' or the archive address is still set); this is neither the window nor a finished switch write. Nothing was changed."
  fi

  if (( DRY_RUN )); then
    if (( RESUME )); then
      echo "The values file would not be changed; the switch would be planned, checked and applied if still pending."
    else
      echo "Would set enable_apex_alias_records and enable_cutover_login_alarm to true and"
      echo "clear archive_platform_url, then plan, check, apply."
    fi
    cr_unproved "anything beyond the preconditions: a dry run changes and checks nothing else"
    cr_finish
  fi

  URL_PAIR=()
  grep -qE "$URL_PATTERN" "$TFVARS_PATH" && URL_PAIR=('archive_platform_url=""')
  run_settings_stage "record switch" \
    "This is the record switch: the apex and www move to the platform behind the migration
notice, and the legacy names riding them are removed. The final crawl must already
be finished and election 191's results saved, because nothing reaches the legacy site by
name after this; the legacy site's freeze is not a precondition. APPLY attests that they are." \
    "what is served: the record lookups against a Route 53 nameserver and verify-cutover-notice.sh --front-door --expect-notice follow as their own steps" \
    record_switch_plan_problems true "$RIDING_JSON" -- record_switch_plan_problems false "$RIDING_JSON" -- \
    enable_apex_alias_records=true enable_cutover_login_alarm=true "${URL_PAIR[@]}"
fi

# ── STAGE notice-raise ───────────────────────────────────────────────────────

if [[ "$STAGE" == notice-raise ]]; then
  command -v jq >/dev/null || cr_die "jq is not installed; the raise plan cannot be checked without it. Nothing was changed."
  STAGE_TMP="$(mktemp -d)"
  chmod 700 "$STAGE_TMP"
  cr_cleanup rm -rf "$STAGE_TMP"

  for f in enable_platform_custom_domain enable_apex_alias_records enable_cutover_notice enable_preview_record; do
    echo "  ${f}: $(read_bool "$f" "$TFVARS_PATH")"
    require_set "$f"
  done
  echo ""
  require_true enable_platform_custom_domain "the custom domain is not on, and the notice needs preview on it"
  [[ "$(read_bool enable_apex_alias_records "$TFVARS_PATH")" == true ]] \
    || cr_die "enable_apex_alias_records is not true: the apex has not been switched, so this is before the window, not a rollback; the window stage raises the notice there. Nothing was changed."
  refuse_rehearsal
  refuse_launch_base_address

  CUR_NOTICE="$(read_bool enable_cutover_notice "$TFVARS_PATH")"
  CUR_PREVIEW="$(read_bool enable_preview_record "$TFVARS_PATH")"
  RESUME=0
  if [[ "$CUR_NOTICE" == false && "$CUR_PREVIEW" == false ]]; then
    :
  elif [[ "$CUR_NOTICE" == true && "$CUR_PREVIEW" == true ]]; then
    RESUME=1
    echo "The values file already holds the notice-raise settings."
  else
    cr_die "the notice-raise settings are half set (the notice reads '${CUR_NOTICE}' and the preview '${CUR_PREVIEW}'); this is neither the launched site nor a finished raise. Nothing was changed."
  fi

  if (( DRY_RUN )); then
    if (( RESUME )); then
      echo "The values file would not be changed; the raise would be planned, checked and applied if still pending."
    else
      echo "Would set enable_cutover_notice and enable_preview_record to true, then plan, check, apply."
    fi
    cr_unproved "anything beyond the preconditions: a dry run changes and checks nothing else"
    cr_finish
  fi

  run_settings_stage "notice raise" \
    "This raises the migration notice again: www and the apex show the notice, preview serves
the platform to the operator, and the cutover-window alarms are removed until the notice
lifts." \
    "the preview base-address deploy (./deploy_to_aws.sh --target production), verify-host-env.sh and verify-cutover-notice.sh --front-door --expect-notice follow as their own steps" \
    notice_raise_plan_problems true -- notice_raise_plan_problems false -- \
    enable_cutover_notice=true enable_preview_record=true
fi

# ── STAGE nip-io-removal ─────────────────────────────────────────────────────

ORIGIN_DNS_PATTERN='^[[:space:]]*lightsail_origin_dns[[:space:]]*='

# The values file without the lightsail_origin_dns assignment and the comment
# paragraph directly above it: the comment lines with no blank line or setting
# between them and the assignment. Every other line is kept as written.
drop_origin_dns() {
  awk '
    /^[ \t]*#/ { held = held $0 "\n"; next }
    /^[ \t]*lightsail_origin_dns[ \t]*=/ { held = ""; next }
    { printf "%s", held; held = ""; print }
    END { printf "%s", held }
  ' "$1"
}

if [[ "$STAGE" == nip-io-removal ]]; then
  load_flags enable_origin_record enable_origin_https close_origin_port_80
  require_flags true "the hop must already run https-only to the origin name, with port 80 closed, before the plaintext name can go" \
    enable_origin_record enable_origin_https close_origin_port_80
  # The live distribution, not the configuration: a gate written but never
  # applied would still send every request through the name being removed.
  origin_hop_encrypted "$TF_DIR" us-east-1 \
    || cr_die "the live distribution does not reach its origin https-only (${ORIGIN_TLS_REASON}), so the plaintext name may still be in use. Nothing was changed."
  echo "  the live origin protocol: ${ORIGIN_TLS_POLICY}"

  ASSIGNMENTS="$(grep -cE "$ORIGIN_DNS_PATTERN" "$TFVARS_PATH" || [[ $? == 1 ]])"
  if (( ASSIGNMENTS > 1 )); then
    cr_die "lightsail_origin_dns is set ${ASSIGNMENTS} times in the production values file, which Terraform refuses; this is not a file the stage can rewrite. Nothing was changed."
  fi
  RESUME=0
  if (( ASSIGNMENTS == 0 )); then
    RESUME=1
    echo "The values file no longer sets lightsail_origin_dns."
  fi

  if (( DRY_RUN )); then
    if (( RESUME )); then
      echo "The values file would not be changed; production would be planned to prove it plans clean without the name."
    else
      echo "Would remove lightsail_origin_dns and the comment above it from the values file, then plan to prove nothing changes."
    fi
    cr_unproved "anything beyond the preconditions: a dry run changes and checks nothing else"
    cr_finish
  fi

  echo "Planning production read-only at its current values."
  plan_tree -lock=false
  case "$PLAN_RC" in
    0) echo "Nothing is pending." ;;
    2)
      grep -E '^Plan: ' <<<"$PLAN_OUT" || [[ $? == 1 ]]
      cr_error "changes are pending in the production tree; apply them first with scripts/terraform-apply.sh --target production, then re-run. The values file is unchanged"
      cr_unproved "the nip.io removal: refused with changes pending"
      cr_finish
      ;;
    *)
      cr_error "the read-only plan of production failed (exit ${PLAN_RC}); the values file is unchanged"
      cr_unproved "the nip.io removal: terraform could not plan the current values"
      cr_finish
      ;;
  esac
  if (( RESUME )); then
    cr_proved "lightsail_origin_dns is already out of the production values file, and production plans clean without it"
    cr_finish
  fi

  # The rewrite must remove the assignment and comment lines and nothing else:
  # judged by a plain line diff, independent of the function that made it.
  NEW_CONTENT="$(drop_origin_dns "$TFVARS_PATH")"
  DIFF_RC=0
  DIFF_OUT="$(diff "$TFVARS_PATH" <(printf '%s\n' "$NEW_CONTENT"))" || DIFF_RC=$?
  (( DIFF_RC == 1 )) \
    || cr_die "the rewrite without lightsail_origin_dns could not be compared with the values file (diff exit ${DIFF_RC}); the values file is unchanged."
  REMOVED="$(sed -n 's/^< //p' <<<"$DIFF_OUT")"
  BAD_REMOVED="$(grep -vE "${ORIGIN_DNS_PATTERN}|^[[:space:]]*#|^\$" <<<"$REMOVED" || [[ $? == 1 ]])"
  REMOVED_ASSIGNMENTS="$(grep -cE "$ORIGIN_DNS_PATTERN" <<<"$REMOVED" || [[ $? == 1 ]])"
  if grep -q '^> ' <<<"$DIFF_OUT" || [[ -n "$BAD_REMOVED" || "$REMOVED_ASSIGNMENTS" != 1 ]] \
     || grep -qE "$ORIGIN_DNS_PATTERN" <<<"$NEW_CONTENT"; then
    cr_die "the rewrite without lightsail_origin_dns did not come out as exactly that line and its comment removed; the values file is unchanged."
  fi

  # Once the hop is https-only the value is not read, so the plan without it
  # must be exactly the plan with it: no change at all.
  echo "Planning production read-only without the name before writing anything."
  plan_tree -lock=false -var 'lightsail_origin_dns='
  case "$PLAN_RC" in
    0) echo "  Production plans clean without lightsail_origin_dns." ;;
    2)
      grep -E '^Plan: ' <<<"$PLAN_OUT" || [[ $? == 1 ]]
      cr_error "the plan without lightsail_origin_dns changes production, so the value is still read; the values file is unchanged"
      cr_unproved "the nip.io removal: the name is still in use"
      cr_finish
      ;;
    *)
      cr_error "the read-only plan without lightsail_origin_dns failed (exit ${PLAN_RC}); the values file is unchanged"
      cr_unproved "the nip.io removal: terraform could not plan without the name"
      cr_finish
      ;;
  esac
  echo ""

  echo "Values-file change in ${TFVARS_PATH} (the lines removed):"
  sed 's/^/-/' <<<"$REMOVED" | tfvars_mask /dev/stdin
  echo ""
  echo "This removes lightsail_origin_dns, the third-party nip.io name CloudFront reached"
  echo "the origin through while the hop was plaintext, and the comment above it, from the"
  echo "production values file. The hop already runs https-only to the origin name, and the"
  echo "plan without it changes nothing, so nothing is applied. Afterwards, turning"
  echo "enable_origin_https off is refused at plan until a resolvable name is set again."
  echo "Type APPLY to write this to the values file."
  if ! confirm_from_tty "Type APPLY to continue: " "APPLY"; then
    cr_die "Aborted: the values file is unchanged."
  fi
  # Replaced atomically: the new file lands whole or not at all, and the link into the private checkout is kept.
  printf '%s\n' "$NEW_CONTENT" | tfvars_replace "$TFVARS_PATH"
  if grep -qE "$ORIGIN_DNS_PATTERN" "$TFVARS_PATH"; then
    cr_die "lightsail_origin_dns still reads back from ${TFVARS_PATH}; re-run this command."
  fi
  echo "  The values file no longer sets lightsail_origin_dns."
  plan_tree -lock=false
  if [[ "$PLAN_RC" != 0 ]]; then
    cr_error "the values file no longer sets lightsail_origin_dns, but production now plans changes or cannot be planned (exit ${PLAN_RC}); nothing was applied, and a re-run checks again"
    cr_unproved "the nip.io removal: production does not plan clean without the name"
    cr_finish
  fi
  cr_proved "lightsail_origin_dns is out of the production values file, and production plans clean without it"
  cr_finish
fi

# ── STAGE my-removal ─────────────────────────────────────────────────────────

MY_DOMAIN="footbag.org"
# The Workspace map keys the stage removes: my itself and every name under it.
MY_KEYS='^(my|.+\.my)$'

# The my removal: destroyed, only the my mail and text records and the *.my
# site names, every one the state holds; nothing created or updated.
my_removal_plan_problems() {
  jq -r 'def mine: test("^aws_route53_record\\.workspace_(mx|txt)\\[\"my\"\\]$|^aws_route53_record\\.workspace_cname\\[\"[^\"]+\\.my\"\\]$");'"${PLAN_PRELUDE}"'
      ($del[] | select(mine | not) | "would destroy \(.)"),
      ($prior[] | select(mine) | select(IN($del[]) | not) | "leaves \(.) in place"),
      ($cre[] | "would create \(.)"),
      ($upd[] | "would update \(.)")
  '
}

# Asks one Route 53 nameserver for each removed name and requires NXDOMAIN.
# Sets MY_NS to the nameserver asked; any other answer, or none, ends the run.
my_names_gone() {
  local entry name rtype out rc st bad=0
  tf_out -json route53_name_servers
  MY_NS="$(jq -r '.[0] // empty' <<<"$TF_OUT")"
  if [[ -z "$MY_NS" ]]; then
    cr_error "the tree's route53_name_servers output names no nameserver, so the removed names could not be asked"
    cr_unproved "the my removal is applied, but whether the names are gone could not be read; re-run this command to ask again"
    cr_finish
  fi
  for entry in "${MY_LOOKUPS[@]}"; do
    name="${entry% *}"
    rtype="${entry#* }"
    rc=0
    out="$("$DIG_BIN" +noall +comments +answer +norecurse +tries=3 +time=3 "@${MY_NS}" "$name" "$rtype" 2>&1)" || rc=$?
    st="$(sed -nE '/status: /{s/.*status: ([A-Z]+).*/\1/p;q;}' <<<"$out")"
    if [[ "$rc" != 0 || -z "$st" ]]; then
      cr_error "${name} ${rtype} could not be asked of ${MY_NS} (dig exit ${rc}): $(tail -n 1 <<<"$out")"
      bad=1
    elif [[ "$st" != NXDOMAIN ]]; then
      cr_error "${MY_NS} answers ${st} for ${name} ${rtype}, not NXDOMAIN, so the name is still served"
      bad=1
    else
      echo "  ${name} ${rtype}: NXDOMAIN on ${MY_NS}"
    fi
  done
  if (( bad )); then
    cr_unproved "the my removal: a removed name still answers or could not be asked; re-run this command to ask again"
    cr_finish
  fi
}

if [[ "$STAGE" == my-removal ]]; then
  command -v jq >/dev/null || cr_die "jq is not installed; the removal plan cannot be checked without it. Nothing was changed."
  STAGE_TMP="$(mktemp -d)"
  chmod 700 "$STAGE_TMP"
  cr_cleanup rm -rf "$STAGE_TMP"

  for f in enable_cutover_notice enable_preview_record enable_legacy_mirror_records enable_apex_alias_records; do
    require_set "$f"
  done
  load_flags enable_cutover_notice enable_preview_record enable_legacy_mirror_records enable_apex_alias_records launch_www_base_address
  require_flags false "production is not launched yet, and the my names stay until after launch" \
    enable_cutover_notice enable_preview_record enable_legacy_mirror_records launch_www_base_address
  require_flags true "the apex has not been switched to the platform, so this is not after launch" enable_apex_alias_records
  refuse_rehearsal
  for m in workspace_mx_records workspace_txt_records workspace_cname_records; do
    if grep -qx 'g' <<<"$(map_keys "$m" "$TFVARS_PATH")"; then
      cr_die "${m} still carries g: the launch removes the g entries, so this is not after launch. Nothing was changed."
    fi
  done

  # Each my entry the file carries, and the lookup that proves it gone.
  MY_LOOKUPS=()
  MY_FOUND=0
  for m in workspace_mx_records workspace_txt_records workspace_cname_records; do
    while IFS= read -r k; do
      [[ -n "$k" && "$k" =~ $MY_KEYS ]] || continue
      MY_FOUND=$(( MY_FOUND + 1 ))
      case "$m" in
        workspace_mx_records) MY_LOOKUPS+=("${k}.${MY_DOMAIN} MX") ;;
        workspace_txt_records) MY_LOOKUPS+=("${k}.${MY_DOMAIN} TXT") ;;
        workspace_cname_records) MY_LOOKUPS+=("${k}.${MY_DOMAIN} CNAME") ;;
      esac
      echo "  ${m}: ${k}"
    done < <(map_keys "$m" "$TFVARS_PATH")
  done
  RESUME=0
  if (( MY_FOUND == 0 )); then
    RESUME=1
    echo "The values file already carries no my entry."
    MY_LOOKUPS=("my.${MY_DOMAIN} MX" "my.${MY_DOMAIN} TXT")
  fi

  if (( DRY_RUN )); then
    if (( RESUME )); then
      echo "The values file would not be changed; the removal would be planned, checked and applied if still pending, and my looked up on a Route 53 nameserver."
    else
      echo "Would remove the my and *.my entries from the Workspace maps, then plan, check, apply, and look each name up on a Route 53 nameserver."
    fi
    cr_unproved "anything beyond the preconditions: a dry run changes and checks nothing else"
    cr_finish
  fi

  if (( RESUME )); then
    echo "Planning production read-only to see whether the state holds the my removal."
    plan_tree -lock=false
    case "$PLAN_RC" in
      0) ;;
      2)
        echo "Changes are pending; checking that they are exactly the my removal."
        check_stage_plan "my removal" my_removal_plan_problems --
        ;;
      *)
        cr_error "the read-only plan of production failed (exit ${PLAN_RC}); nothing was applied"
        cr_unproved "the my removal: the state could not be read"
        cr_finish
        ;;
    esac
  else
    echo "Planning production read-only at its current values, so the apply carries only the my removal."
    plan_tree -lock=false
    case "$PLAN_RC" in
      0) echo "Nothing else is pending." ;;
      2)
        grep -E '^Plan: ' <<<"$PLAN_OUT" || [[ $? == 1 ]]
        cr_error "other changes are pending in the production tree besides the my removal; apply them first with scripts/terraform-apply.sh --target production, then re-run. The values file is unchanged and nothing was applied"
        cr_unproved "the my removal: refused with other changes pending"
        cr_finish
        ;;
      *)
        cr_error "the read-only plan of production at its current values failed (exit ${PLAN_RC}); the values file is unchanged and nothing was applied"
        cr_unproved "the my removal: terraform could not plan the current values"
        cr_finish
        ;;
    esac

    NEW_CONTENT="$(drop_workspace_entries "$TFVARS_PATH" "$MY_KEYS")" \
      || cr_die "a Workspace map or one of its my entries in the values file never closes, so the my entries cannot be removed safely; the values file is unchanged."
    # The rewrite must remove the my entries and nothing else: judged by a
    # plain line diff, and by every other key of each map surviving.
    rewrite_ok=1
    DIFF_RC=0
    DIFF_OUT="$(diff "$TFVARS_PATH" <(printf '%s\n' "$NEW_CONTENT"))" || DIFF_RC=$?
    (( DIFF_RC == 1 )) || cr_die "the rewrite without the my entries could not be compared with the values file (diff exit ${DIFF_RC}); the values file is unchanged."
    REMOVED="$(sed -n 's/^< //p' <<<"$DIFF_OUT")"
    BAD_REMOVED="$(grep -vE '^[[:space:]]*"(my|[^"]+\.my)"[[:space:]]*=|^[[:space:]]*"[^"]*",?[[:space:]]*$|^[[:space:]]*\],?[[:space:]]*$|^$' <<<"$REMOVED" || [[ $? == 1 ]])"
    [[ -z "$BAD_REMOVED" ]] || rewrite_ok=0
    grep -q '^> ' <<<"$DIFF_OUT" && rewrite_ok=0
    for m in workspace_mx_records workspace_txt_records workspace_cname_records; do
      want="$(map_keys "$m" "$TFVARS_PATH" | grep -vE "$MY_KEYS" || [[ $? == 1 ]])"
      got="$(map_keys "$m" <(printf '%s\n' "$NEW_CONTENT"))"
      [[ "$want" == "$got" ]] || rewrite_ok=0
    done
    (( rewrite_ok )) || cr_die "the rewrite without the my entries did not come out as exactly those entries removed; the values file is unchanged."

    # Planned with the new maps before the file is touched. The override
    # carries only the three Workspace maps, which hold DNS values and no
    # operator address.
    OVERRIDE="${STAGE_TMP}/my-removal-override.tfvars"
    for m in workspace_mx_records workspace_txt_records workspace_cname_records; do
      map_block "$m" <(printf '%s\n' "$NEW_CONTENT")
    done > "$OVERRIDE"
    echo "Planning production read-only without the my entries before writing anything."
    check_stage_plan "my removal" my_removal_plan_problems -- -var-file="$OVERRIDE"
    echo ""

    echo "Values-file change in ${TFVARS_PATH} (the lines removed):"
    sed 's/^/-/' <<<"$REMOVED" | tfvars_mask /dev/stdin
    echo ""
    echo "This removes the my and *.my entries from the Workspace maps and applies production:"
    echo "mail to @my.footbag.org addresses stops, and the Workspace site names under my stop"
    echo "resolving. APPLY attests that the IFPA secretary has confirmed Google made"
    echo "footbag.org the Workspace's primary domain."
    echo "Type APPLY to write this to the values file and apply production."
    if ! confirm_from_tty "Type APPLY to continue: " "APPLY"; then
      cr_die "Aborted: the values file is unchanged and nothing was applied."
    fi
    # Replaced atomically: the new file lands whole or not at all, and the link into the private checkout is kept.
    printf '%s\n' "$NEW_CONTENT" | tfvars_replace "$TFVARS_PATH"
    for m in workspace_mx_records workspace_txt_records workspace_cname_records; do
      if grep -qE "$MY_KEYS" <<<"$(map_keys "$m" "$TFVARS_PATH")"; then
        cr_die "${m} still reads back with a my entry from ${TFVARS_PATH}; nothing was applied."
      fi
    done
    echo "  The my entries are removed and read back."
    echo ""
  fi

  if (( ! RESUME )) || [[ "$PLAN_RC" == 2 ]]; then
    echo "== applying production =="
    # Run directly rather than through cr_run: on production it asks for a typed
    # APPLY on the terminal.
    if ! bash "$APPLY_CMD" --target "$TARGET"; then
      cr_error "the values file holds the my removal but the production apply did not land; re-run this command to finish it"
      cr_unproved "the my removal: the apply failed"
      cr_finish
    fi
    plan_tree -lock=false
    if [[ "$PLAN_RC" != 0 ]]; then
      cr_error "after the apply, production still plans changes (exit ${PLAN_RC}); re-run this command to finish the my removal"
      cr_unproved "the my removal: the state does not yet hold it"
      cr_finish
    fi
  fi
  my_names_gone
  NAMES=""
  for entry in "${MY_LOOKUPS[@]}"; do NAMES="${NAMES:+${NAMES}, }${entry}"; done
  cr_proved "the my entries are out of production: applied through scripts/terraform-apply.sh, the tree plans clean, and ${MY_NS} answers nothing for ${NAMES}"
  if (( RESUME )); then
    cr_unproved "the *.my site names: a re-run after the write no longer knows them, so only my was asked; the run that removed them asked each"
  fi
  cr_unproved "the cutover log: record this run's plan output there, as the after-launch item asks"
  cr_finish
fi

# ── STAGE retained-names ─────────────────────────────────────────────────────

if [[ "$STAGE" == retained-names ]]; then
  require_set enable_legacy_mirror_records
  load_flags enable_legacy_mirror_records
  require_flags true "the launch has already taken the mirror down, so there is no record left to keep" enable_legacy_mirror_records
  refuse_rehearsal
  refuse_launch_base_address

  # Read first, so a list this stage could not rewrite whole is refused.
  load_retained
  MIRRORED="$(for m in legacy_mirror_a_records legacy_mirror_cname_records legacy_mirror_mx_records legacy_mirror_txt_records; do
    map_keys "$m" "$TFVARS_PATH"; done | sort -u)"
  RIDERS="$(map_keys legacy_apex_cname_records "$TFVARS_PATH" | sort -u)"
  # A name riding the apex follows it onto the platform, and IFPA's own names
  # are not the legacy webmaster's, so neither can be kept.
  CANNOT="$(sort -u <<<"${RIDERS}
$(grep -xE 'g|ifpa|my|www|preview|archive|origin' <<<"$MIRRORED" || [[ $? == 1 ]])" | grep . || [[ $? == 1 ]])"
  if (( NAMES_GIVEN )); then
    RETAINED="$(tr -s '[:space:]' '\n' <<<"$NAMES" | grep . | sort -u || [[ $? == 1 ]])"
    [[ -z "$RETAINED" ]] || ! grep -qvxE '[a-z0-9.-]+' <<<"$RETAINED" \
      || cr_die "--names takes lowercase names below footbag.org, such as \"lists db\". Nothing was changed."
  else
    RETAINED="$(grep -vxFf <(printf '%s\n' "$CANNOT") <<<"$MIRRORED" | grep . || [[ $? == 1 ]])"
    [[ -n "$RETAINED" ]] || cr_die "the values file mirrors no name that can be kept. Nothing was changed."
  fi
  RETAINED_UNTIL=""
  [[ -z "$RETAINED" ]] || RETAINED_UNTIL="$RETAINED_LAST_DAY"
  require_retained_sound
  echo "  cannot be kept: $(paste -sd ' ' <<<"${CANNOT:-none}")"
  DROPPED="$(grep -vxFf <(printf '%s\n' "$CANNOT" "$RETAINED" | grep . || [[ $? == 1 ]]) <<<"$MIRRORED" | grep . || [[ $? == 1 ]])"
  [[ -z "$DROPPED" ]] || echo "  leaving at launch: $(paste -sd ' ' <<<"$DROPPED")"

  NAMES_LINE="legacy_retained_names = [$([[ -z "$RETAINED" ]] || sed 's/.*/"&"/' <<<"$RETAINED" | paste -sd ',' | sed 's/,/, /g')]"
  UNTIL_LINE="legacy_retained_until = \"${RETAINED_UNTIL}\""
  NEW_CONTENT="$(NAMES_LINE="$NAMES_LINE" UNTIL_LINE="$UNTIL_LINE" awk '
    /^[ \t]*legacy_retained_names[ \t]*=/ { if (!n++) print ENVIRON["NAMES_LINE"]; next }
    /^[ \t]*legacy_retained_until[ \t]*=/ { if (!u++) print ENVIRON["UNTIL_LINE"]; next }
    { print }
    END { if (!n) print ENVIRON["NAMES_LINE"]; if (!u) print ENVIRON["UNTIL_LINE"] }
  ' "$TFVARS_PATH")"
  DIFF_RC=0
  DIFF_OUT="$(diff "$TFVARS_PATH" <(printf '%s\n' "$NEW_CONTENT"))" || DIFF_RC=$?
  if (( DIFF_RC == 0 )); then
    echo "The values file already reads so."
    cr_proved "the names kept for the legacy webmaster were already: $(paste -sd ' ' <<<"${RETAINED:-none}")"
    cr_finish
  fi
  (( DIFF_RC == 1 )) || cr_die "the rewrite could not be compared with the values file (diff exit ${DIFF_RC}); the values file is unchanged."
  REMOVED="$(sed -n 's/^< //p' <<<"$DIFF_OUT")"
  ADDED="$(sed -n 's/^> //p' <<<"$DIFF_OUT")"
  rewrite_ok=1
  [[ -z "$REMOVED" ]] || ! grep -vqE "${RETAINED_NAMES_PATTERN}|${RETAINED_UNTIL_PATTERN}" <<<"$REMOVED" || rewrite_ok=0
  ! grep -vqxF -e "$NAMES_LINE" -e "$UNTIL_LINE" <<<"$ADDED" || rewrite_ok=0
  (( rewrite_ok )) || cr_die "the rewrite did not come out as exactly the two settings; the values file is unchanged."

  echo ""
  echo "Values-file change in ${TFVARS_PATH}:"
  { [[ -z "$REMOVED" ]] || sed 's/^/-/' <<<"$REMOVED"; sed 's/^/+/' <<<"$ADDED"; } | tfvars_mask /dev/stdin
  echo ""
  if (( DRY_RUN )); then
    cr_unproved "the values file: a dry run writes nothing"
    cr_finish
  fi
  echo "Nothing is applied to AWS: the launch reads these settings when it takes the"
  echo "mirror down, and keeps the names listed until ${RETAINED_LAST_DAY}."
  echo "Type APPLY to write this to the values file."
  if ! confirm_from_tty "Type APPLY to continue: " "APPLY"; then
    cr_die "Aborted: the values file is unchanged."
  fi
  ASKED="$RETAINED"
  ASKED_UNTIL="$RETAINED_UNTIL"
  printf '%s\n' "$NEW_CONTENT" | tfvars_replace "$TFVARS_PATH" \
    || cr_die "the values file could not be written."
  load_retained
  [[ "$RETAINED" == "$ASKED" && "$RETAINED_UNTIL" == "$ASKED_UNTIL" ]] \
    || cr_die "the two settings do not read back from ${TFVARS_PATH} as written."
  if [[ -n "$RETAINED" ]]; then
    cr_proved "the launch keeps $(wc -l <<<"$RETAINED" | tr -d ' ') names for the legacy webmaster until ${RETAINED_UNTIL}: $(paste -sd ' ' <<<"$RETAINED")"
  else
    cr_proved "the launch keeps no name for the legacy webmaster"
  fi
  cr_finish
fi

# ── STAGE retained-removal ───────────────────────────────────────────────────

# The removal: destroyed, only legacy mirror records, every one the state
# holds (after launch the state holds no mirror record but a retained one);
# nothing created or updated.
retained_removal_plan_problems() {
  jq -r 'def mine: test("^aws_route53_record\\.legacy_mirror_(a|cname|mx|txt)\\[\"[^\"]+\"\\]$");'"${PLAN_PRELUDE}"'
      ($del[] | select(mine | not) | "would destroy \(.)"),
      ($prior[] | select(mine) | select(IN($del[]) | not) | "leaves \(.) in place"),
      ($cre[] | "would create \(.)"),
      ($upd[] | "would update \(.)")
  '
}

# Asks one Route 53 nameserver for each removed name and requires NXDOMAIN,
# which Route 53 answers for a name holding no record of any type, so one
# question per name settles it whatever records it carried.
retained_names_gone() {
  local name out rc st bad=0 ns
  tf_out -json route53_name_servers
  ns="$(jq -r '.[0] // empty' <<<"$TF_OUT")"
  if [[ -z "$ns" ]]; then
    cr_error "the tree's route53_name_servers output names no nameserver, so the removed names could not be asked"
    cr_unproved "the retained-name removal is applied, but whether the names are gone could not be read; re-run this command to ask again"
    cr_finish
  fi
  RETAINED_NS="$ns"
  while IFS= read -r name; do
    [[ -n "$name" ]] || continue
    rc=0
    out="$("$DIG_BIN" +noall +comments +answer +norecurse +tries=3 +time=3 "@${ns}" "${name}.${MY_DOMAIN}" A 2>&1)" || rc=$?
    st="$(sed -nE '/status: /{s/.*status: ([A-Z]+).*/\1/p;q;}' <<<"$out")"
    if [[ "$rc" != 0 || -z "$st" ]]; then
      cr_error "${name}.${MY_DOMAIN} could not be asked of ${ns} (dig exit ${rc}): $(tail -n 1 <<<"$out")"
      bad=1
    elif [[ "$st" != NXDOMAIN ]]; then
      cr_error "${ns} answers ${st} for ${name}.${MY_DOMAIN}, not NXDOMAIN, so the name is still served"
      bad=1
    else
      echo "  ${name}.${MY_DOMAIN}: NXDOMAIN on ${ns}"
    fi
  done <<<"$RETAINED_ASKED"
  if (( bad )); then
    cr_unproved "the retained-name removal: a removed name still answers or could not be asked; re-run this command to ask again"
    cr_finish
  fi
}

if [[ "$STAGE" == retained-removal ]]; then
  command -v jq >/dev/null || cr_die "jq is not installed; the removal plan cannot be checked without it. Nothing was changed."
  STAGE_TMP="$(mktemp -d)"
  chmod 700 "$STAGE_TMP"
  cr_cleanup rm -rf "$STAGE_TMP"

  for f in enable_cutover_notice enable_preview_record enable_legacy_mirror_records enable_apex_alias_records; do
    require_set "$f"
  done
  load_flags enable_cutover_notice enable_preview_record enable_legacy_mirror_records enable_apex_alias_records launch_www_base_address
  require_flags false "production is not launched yet, and the retained names leave only after launch" \
    enable_cutover_notice enable_preview_record enable_legacy_mirror_records launch_www_base_address
  require_flags true "the apex has not been switched to the platform, so this is not after launch" enable_apex_alias_records
  refuse_rehearsal

  load_retained
  RESUME=0
  if [[ -z "$RETAINED" ]]; then
    RESUME=1
    echo "The values file already keeps no name for the legacy webmaster."
  else
    while IFS= read -r n; do echo "  retained until ${RETAINED_UNTIL:-<no date>}: ${n}"; done <<<"$RETAINED"
  fi
  RETAINED_ASKED="$RETAINED"

  if (( DRY_RUN )); then
    if (( RESUME )); then
      echo "The values file would not be changed; the removal would be planned, checked and applied if still pending."
    else
      echo "Would set legacy_retained_names to [] and legacy_retained_until to \"\", then plan, check, apply, and look each name up on a Route 53 nameserver."
    fi
    cr_unproved "anything beyond the preconditions: a dry run changes and checks nothing else"
    cr_finish
  fi

  if (( RESUME )); then
    echo "Planning production read-only to see whether the state holds the removal."
    plan_tree -lock=false
    case "$PLAN_RC" in
      0) ;;
      2)
        echo "Changes are pending; checking that they are exactly the removal."
        check_stage_plan "retained-name removal" retained_removal_plan_problems --
        # The names are no longer in the file; the pending plan names them.
        RETAINED_ASKED="$(jq -r '.resource_changes[]? | select(.change.actions == ["delete"]) | .address
          | capture("\\[\"(?<n>[^\"]+)\"\\]$").n' <<<"$("$TF_BIN" -chdir="$TF_DIR" show -json "${STAGE_TMP}/stage.tfplan" 2>/dev/null)" | sort -u || [[ $? == 1 ]])"
        ;;
      *)
        cr_error "the read-only plan of production failed (exit ${PLAN_RC}); nothing was applied"
        cr_unproved "the retained-name removal: the state could not be read"
        cr_finish
        ;;
    esac
  else
    echo "Planning production read-only at its current values, so the apply carries only the removal."
    plan_tree -lock=false
    case "$PLAN_RC" in
      0) echo "Nothing else is pending." ;;
      2)
        grep -E '^Plan: ' <<<"$PLAN_OUT" || [[ $? == 1 ]]
        cr_error "other changes are pending in the production tree besides the removal; apply them first with scripts/terraform-apply.sh --target production, then re-run. The values file is unchanged and nothing was applied"
        cr_unproved "the retained-name removal: refused with other changes pending"
        cr_finish
        ;;
      *)
        cr_error "the read-only plan of production at its current values failed (exit ${PLAN_RC}); the values file is unchanged and nothing was applied"
        cr_unproved "the retained-name removal: terraform could not plan the current values"
        cr_finish
        ;;
    esac

    # The new file: each assignment of the two settings emptied where it
    # stood, every other line kept.
    NEW_CONTENT="$(awk '
      /^[ \t]*legacy_retained_names[ \t]*=/ { print "legacy_retained_names = []"; next }
      /^[ \t]*legacy_retained_until[ \t]*=/ { print "legacy_retained_until = \"\""; next }
      { print }
    ' "$TFVARS_PATH")"
    # Judged by a plain line diff: every line removed is one of the two
    # settings, and every line added is one of them emptied.
    rewrite_ok=1
    DIFF_RC=0
    DIFF_OUT="$(diff "$TFVARS_PATH" <(printf '%s\n' "$NEW_CONTENT"))" || DIFF_RC=$?
    (( DIFF_RC == 1 )) || cr_die "the rewrite without the retained names could not be compared with the values file (diff exit ${DIFF_RC}); the values file is unchanged."
    REMOVED="$(sed -n 's/^< //p' <<<"$DIFF_OUT")"
    ADDED="$(sed -n 's/^> //p' <<<"$DIFF_OUT")"
    grep -vqE "${RETAINED_NAMES_PATTERN}|${RETAINED_UNTIL_PATTERN}" <<<"$REMOVED" && rewrite_ok=0
    grep -vqxE 'legacy_retained_names = \[\]|legacy_retained_until = ""' <<<"$ADDED" && rewrite_ok=0
    (( rewrite_ok )) || cr_die "the rewrite without the retained names did not come out as exactly those two settings emptied; the values file is unchanged."

    # Planned with the emptied list before the file is touched. The override
    # carries only the two settings, which hold no operator address.
    OVERRIDE="${STAGE_TMP}/retained-removal-override.tfvars"
    printf '%s\n' 'legacy_retained_names = []' 'legacy_retained_until = ""' > "$OVERRIDE"
    echo "Planning production read-only without the retained names before writing anything."
    check_stage_plan "retained-name removal" retained_removal_plan_problems -- -var-file="$OVERRIDE"
    echo ""

    echo "Values-file change in ${TFVARS_PATH}:"
    { sed 's/^/-/' <<<"$REMOVED"; sed 's/^/+/' <<<"$ADDED"; } | tfvars_mask /dev/stdin
    echo ""
    echo "This removes the legacy webmaster's kept names from the zone and applies production:"
    echo "$(paste -sd ' ' <<<"$RETAINED") stop resolving under footbag.org, whether or not he has"
    echo "moved them, as IFPA agreed for ${RETAINED_UNTIL:-the end date}."
    echo "Type APPLY to write this to the values file and apply production."
    if ! confirm_from_tty "Type APPLY to continue: " "APPLY"; then
      cr_die "Aborted: the values file is unchanged and nothing was applied."
    fi
    # Replaced atomically: the new file lands whole or not at all, and the link into the private checkout is kept.
    printf '%s\n' "$NEW_CONTENT" | tfvars_replace "$TFVARS_PATH"
    load_retained
    [[ -z "$RETAINED" ]] || cr_die "legacy_retained_names still reads back with names from ${TFVARS_PATH}; nothing was applied."
    echo "  The retained names are emptied and read back."
    echo ""
  fi

  if (( ! RESUME )) || [[ "$PLAN_RC" == 2 ]]; then
    echo "== applying production =="
    # Run directly rather than through cr_run: on production it asks for a typed
    # APPLY on the terminal.
    if ! bash "$APPLY_CMD" --target "$TARGET"; then
      cr_error "the values file holds the removal but the production apply did not land; re-run this command to finish it"
      cr_unproved "the retained-name removal: the apply failed"
      cr_finish
    fi
    plan_tree -lock=false
    if [[ "$PLAN_RC" != 0 ]]; then
      cr_error "after the apply, production still plans changes (exit ${PLAN_RC}); re-run this command to finish the removal"
      cr_unproved "the retained-name removal: the state does not yet hold it"
      cr_finish
    fi
  fi
  if [[ -n "$RETAINED_ASKED" ]]; then
    retained_names_gone
    cr_proved "the legacy webmaster's kept names are out of production: the tree plans clean, and ${RETAINED_NS} answers nothing for $(paste -sd ' ' <<<"$RETAINED_ASKED")"
  else
    cr_proved "the retained-name removal is in production: the values file keeps no name and the tree plans clean"
    cr_unproved "the removed names: a re-run after the removal finished no longer knows them, so none was asked; the run that removed them asked each"
  fi
  cr_unproved "the cutover log: record this run's output there"
  cr_finish
fi

# ── STAGE launch ─────────────────────────────────────────────────────────────

if [[ "$STAGE" == launch ]]; then
  launch_stage
fi

# ── STAGE custom-domain ──────────────────────────────────────────────────────

# Everything the custom domain brings, by Terraform address: the platform's
# certificate (the apex, www and preview, from first issuance) with its
# validation, the preview pair, the archive's own certificate and names, and
# the two certificate-expiry alarms. The archive's cookie-domain parameter
# comes with it only while the archive requires signed cookies.
CUSTOM_DOMAIN_SET=(
  "aws_acm_certificate.main[0]"
  'aws_route53_record.cert_validation["footbag.org"]'
  'aws_route53_record.cert_validation["www.footbag.org"]'
  'aws_route53_record.cert_validation["preview.footbag.org"]'
  "aws_acm_certificate_validation.main[0]"
  "aws_route53_record.preview_a[0]"
  "aws_route53_record.preview_aaaa[0]"
  "aws_cloudwatch_metric_alarm.acm_cert_expiry[0]"
  "aws_acm_certificate.archive[0]"
  'aws_route53_record.archive_cert_validation["archive.footbag.org"]'
  "aws_acm_certificate_validation.archive[0]"
  "aws_route53_record.archive_a[0]"
  "aws_route53_record.archive_aaaa[0]"
  "aws_cloudwatch_metric_alarm.acm_archive_cert_expiry[0]"
)
CUSTOM_DOMAIN_OPTIONAL=("aws_ssm_parameter.app_archive_cookie_domain[0]")
PREVIEW_URL="https://preview.footbag.org"
CUSTOM_DOMAIN_ALIASES=(footbag.org www.footbag.org preview.footbag.org)

# After the apply: no other distribution, in this account or another, claims
# or overlaps the names the platform now answers on. CloudFront refuses an
# exact claim at the apply itself, so what this adds is the overlap, such as
# a wildcard held elsewhere, which would take the name back at the first
# change to either distribution. The distribution's own exact alias is
# expected and accepted.
custom_domain_conflicts() {
  local dist alias out rc items bad=0
  tf_out -raw cloudfront_distribution_id
  dist="$TF_OUT"
  for alias in "${CUSTOM_DOMAIN_ALIASES[@]}"; do
    rc=0
    out="$("$AWS_BIN" cloudfront list-conflicting-aliases --distribution-id "$dist" --alias "$alias" --output json 2>&1)" || rc=$?
    if [[ "$rc" != 0 ]]; then
      cr_error "aws cloudfront list-conflicting-aliases for ${alias} failed (exit ${rc}): ${out}"
      bad=1
      continue
    fi
    items="$(jq -r --arg a "$alias" '.ConflictingAliasesList.Items // [] | .[] | select(.Alias != $a) | "\(.Alias) on distribution \(.DistributionId) in account \(.AccountId)"' <<<"$out")" \
      || { cr_error "the conflicting-aliases answer for ${alias} is not the JSON CloudFront documents"; bad=1; continue; }
    if [[ -n "$items" ]]; then
      while IFS= read -r line; do cr_error "${alias} is overlapped by ${line}"; done <<<"$items"
      bad=1
      continue
    fi
    echo "  ${alias}: no other distribution claims or overlaps it"
  done
  if (( bad )); then
    cr_unproved "the custom domain: another distribution claims or overlaps one of its names, or that could not be read; reclaiming a name goes through AWS support"
    cr_finish
  fi
}

if [[ "$STAGE" == custom-domain ]]; then
  command -v jq >/dev/null || cr_die "jq is not installed; the custom-domain plan cannot be checked without it. Nothing was changed."
  STAGE_TMP="$(mktemp -d)"
  chmod 700 "$STAGE_TMP"
  cr_cleanup rm -rf "$STAGE_TMP"

  load_flags enable_archive enable_legacy_mirror_records enable_apex_alias_records enable_cutover_notice \
             enable_platform_custom_domain enable_preview_record enable_archive_custom_domain
  CUR_URL="$(read_url "$TFVARS_PATH")"
  echo "  archive_platform_url: ${CUR_URL:-<empty or absent: www>}"
  echo ""
  refuse_rehearsal
  refuse_launch_base_address
  require_flags true "the custom domain is pass 2's, with the archive stack built and the legacy mirror serving" \
    enable_archive enable_legacy_mirror_records
  require_flags false "the record switch has been made, so the custom domain is long past" enable_apex_alias_records
  require_flags false "the notice needs the custom domain; take the window down first with --stage window --undo" enable_cutover_notice

  tf_out -raw cloudfront_domain
  DISTRIBUTION_URL="https://${TF_OUT}"
  [[ "$TF_OUT" =~ ^[a-z0-9]+\.cloudfront\.net$ ]] \
    || cr_die "the tree's cloudfront_domain output ('${TF_OUT}') is not the distribution's own name. Nothing was changed."
  ON="${FLAG[enable_platform_custom_domain]}${FLAG[enable_preview_record]}${FLAG[enable_archive_custom_domain]}"
  ALL_SET="$(jlist "${CUSTOM_DOMAIN_SET[@]}" "${CUSTOM_DOMAIN_OPTIONAL[@]}")"
  MUST_SET="$(jlist "${CUSTOM_DOMAIN_SET[@]}")"
  MUST_UPDATE="$(jlist "aws_cloudfront_distribution.main[0]" "$BASE_URL_PARAM")"

  RESUME=0
  if (( ! UNDO )); then
    if [[ "$ON" == falsefalsefalse && "$CUR_URL" == "$DISTRIBUTION_URL" ]]; then
      :
    elif [[ "$ON" == truetruetrue && "$CUR_URL" == "$PREVIEW_URL" ]]; then
      RESUME=1
      echo "The values file already holds the custom-domain settings."
    else
      cr_die "the custom-domain settings are half set (the three flags read ${FLAG[enable_platform_custom_domain]}, ${FLAG[enable_preview_record]} and ${FLAG[enable_archive_custom_domain]}, and the archive address '${CUR_URL}', where pass 1 has ${DISTRIBUTION_URL}); this is neither pass 1 nor a finished custom-domain write. Nothing was changed."
    fi
    require_delegation_converged
  else
    if [[ "$ON" == truetruetrue && "$CUR_URL" == "$PREVIEW_URL" ]]; then
      :
    elif [[ "$ON" == falsefalsefalse && "$CUR_URL" == "$DISTRIBUTION_URL" ]]; then
      RESUME=1
      echo "The values file already holds pass 1's settings."
    else
      cr_die "the custom-domain settings are half set (the three flags read ${FLAG[enable_platform_custom_domain]}, ${FLAG[enable_preview_record]} and ${FLAG[enable_archive_custom_domain]}, and the archive address '${CUR_URL}'); this is neither the custom domain nor a finished undo. Nothing was changed."
    fi
  fi

  if (( DRY_RUN )); then
    if (( RESUME )); then
      echo "The values file would not be changed; the plan would be checked and applied if still pending."
    elif (( UNDO )); then
      echo "Would set the three custom-domain flags to false and archive_platform_url to ${DISTRIBUTION_URL}, then plan, check, apply."
    else
      echo "Would set the three custom-domain flags to true and archive_platform_url to ${PREVIEW_URL}, then plan, check, apply."
    fi
    cr_unproved "anything beyond the preconditions: a dry run changes and checks nothing else"
    cr_finish
  fi

  if (( UNDO )); then
    run_settings_stage "custom-domain undo" \
      "This takes the custom domain down: the certificates, preview and the archive's own name
are removed, and the platform and the archive answer on their cloudfront.net names again." \
      "the code-only deploy (./deploy_to_aws.sh --target production), which puts the cloudfront.net base address back on the host, and verify-host-env.sh follow as their own steps" \
      set_plan_problems true '[]' '[]' "$ALL_SET" '[]' null -- \
      set_plan_problems false '[]' '[]' "$ALL_SET" '[]' null -- \
      enable_platform_custom_domain=false enable_preview_record=false enable_archive_custom_domain=false \
      "archive_platform_url=\"${DISTRIBUTION_URL}\""
  fi
  STAGE_AFTER_APPLY=custom_domain_conflicts
  run_settings_stage "custom domain" \
    "This is the custom domain: the platform's certificate for the apex, www and preview, the
preview record, and the archive's own name and certificate. The apply waits on both
certificates validating. www and the apex keep serving the legacy site; the host's base
address becomes preview at the next deploy." \
    "the Turnstile hostname for preview, the code-only deploy (./deploy_to_aws.sh --target production), which syncs the preview base address onto the host, and verify-host-env.sh follow as their own steps" \
    set_plan_problems true "$ALL_SET" "$MUST_SET" '[]' "$MUST_UPDATE" null -- \
    set_plan_problems false "$ALL_SET" "$MUST_SET" '[]' '[]' null -- \
    enable_platform_custom_domain=true enable_preview_record=true enable_archive_custom_domain=true \
    "archive_platform_url=\"${PREVIEW_URL}\""
fi

# ── STAGE ses-domain ─────────────────────────────────────────────────────────

# The domain identity SES sends from once the sender moves onto it: the
# identity and its DKIM, the verification record and the wait on it, the three
# DKIM records, the domain's bounce and complaint topics, and its feedback
# setting.
SES_DOMAIN_SET=(
  "aws_ses_domain_identity.main[0]"
  "aws_ses_domain_dkim.main[0]"
  "aws_route53_record.ses_domain_verification[0]"
  "aws_ses_domain_identity_verification.main[0]"
  "aws_route53_record.ses_dkim[0]"
  "aws_route53_record.ses_dkim[1]"
  "aws_route53_record.ses_dkim[2]"
  "aws_ses_identity_notification_topic.domain_bounce[0]"
  "aws_ses_identity_notification_topic.domain_complaint[0]"
  "aws_sesv2_email_identity_feedback_attributes.domain[0]"
)

if [[ "$STAGE" == ses-domain ]]; then
  command -v jq >/dev/null || cr_die "jq is not installed; the SES domain plan cannot be checked without it. Nothing was changed."
  STAGE_TMP="$(mktemp -d)"
  chmod 700 "$STAGE_TMP"
  cr_cleanup rm -rf "$STAGE_TMP"

  load_flags ses_enable_domain_identity ses_enable_domain_auth
  echo ""
  ON="${FLAG[ses_enable_domain_identity]}${FLAG[ses_enable_domain_auth]}"
  RESUME=0
  if [[ "$ON" == falsefalse ]]; then
    :
  elif [[ "$ON" == truetrue ]]; then
    RESUME=1
    echo "The values file already holds the SES domain settings."
  else
    cr_die "the SES domain settings are half set (identity ${FLAG[ses_enable_domain_identity]}, authentication ${FLAG[ses_enable_domain_auth]}); they go on together, in one apply. Nothing was changed."
  fi
  require_delegation_converged

  if (( DRY_RUN )); then
    if (( RESUME )); then
      echo "The values file would not be changed; the plan would be checked and applied if still pending."
    else
      echo "Would set ses_enable_domain_identity and ses_enable_domain_auth to true, then plan, check, apply."
    fi
    cr_unproved "anything beyond the preconditions: a dry run changes and checks nothing else"
    cr_finish
  fi

  SES_SET="$(jlist "${SES_DOMAIN_SET[@]}")"
  run_settings_stage "SES domain" \
    "This is the SES domain identity: its verification and DKIM records are published and the
apply waits, up to 45 minutes, for SES to verify the domain. SES abandons a domain left
unverified for about 72 hours, so the sender cutover follows the same day." \
    "CRED bash scripts/ses-sender-cutover.sh --target production, then CRED bash scripts/verify-host-env.sh --target production, follow as their own steps" \
    set_plan_problems true "$SES_SET" "$SES_SET" '[]' '[]' '[]' -- \
    set_plan_problems false "$SES_SET" "$SES_SET" '[]' '[]' '[]' -- \
    ses_enable_domain_identity=true ses_enable_domain_auth=true
fi

# ── STAGE window ─────────────────────────────────────────────────────────────

if [[ "$STAGE" == window ]]; then
  command -v jq >/dev/null || cr_die "jq is not installed; the window plan cannot be checked without it. Nothing was changed."
  STAGE_TMP="$(mktemp -d)"
  chmod 700 "$STAGE_TMP"
  cr_cleanup rm -rf "$STAGE_TMP"

  load_flags enable_platform_custom_domain enable_preview_record enable_legacy_mirror_records \
             enable_apex_alias_records enable_cutover_notice rehearse_launch_base_address enable_cutover_login_alarm
  echo ""
  refuse_launch_base_address
  require_flags true "the window serves the platform on preview behind the notice, which needs the custom domain and the preview record" \
    enable_platform_custom_domain enable_preview_record
  require_flags true "the legacy mirror is off, so this is past launch; the rollback raise is --stage notice-raise" enable_legacy_mirror_records
  require_flags false "the record switch has been made; from here the notice is the launch's and the rollback's" enable_apex_alias_records

  ALARMS="$(jlist "${WINDOW_ALARMS[@]}" "$WINDOW_LOGIN_ALARM")"
  MUST_ALARMS="${WINDOW_ALARMS[*]}"
  [[ "${FLAG[enable_cutover_login_alarm]}" == true ]] && MUST_ALARMS="${MUST_ALARMS} ${WINDOW_LOGIN_ALARM}"
  # shellcheck disable=SC2086 # the addresses hold no space
  MUST_ALARMS="$(jlist $MUST_ALARMS)"
  NOTICE="${FLAG[enable_cutover_notice]}"
  REHEARSAL="${FLAG[rehearse_launch_base_address]}"
  RETURNING=0
  RESUME=0
  if (( ! UNDO )); then
    if [[ "$NOTICE" == false && "$REHEARSAL" == false ]]; then
      :
    elif [[ "$NOTICE" == false && "$REHEARSAL" == true ]]; then
      RETURNING=1
      echo "The launch rehearsal is in progress; this is its return to the window."
    elif [[ "$NOTICE" == true && "$REHEARSAL" == false ]]; then
      RESUME=1
      echo "The values file already holds the window settings."
    else
      cr_die "the notice and the rehearsal base address are both on; this is neither the window nor the rehearsal. Nothing was changed."
    fi
  else
    if [[ "$REHEARSAL" == true ]]; then
      cr_die "the launch rehearsal is in progress; its return (--stage window) comes before the window is taken down. Nothing was changed."
    elif [[ "$NOTICE" == true ]]; then
      :
    else
      RESUME=1
      echo "The values file already holds the notice off."
    fi
  fi

  if (( DRY_RUN )); then
    if (( RESUME )); then
      echo "The values file would not be changed; the plan would be checked and applied if still pending."
    elif (( UNDO )); then
      echo "Would set enable_cutover_notice to false, then plan, check, apply."
    elif (( RETURNING )); then
      echo "Would set rehearse_launch_base_address to false and enable_cutover_notice to true, then plan, check, apply."
    else
      echo "Would set enable_cutover_notice to true, then plan, check, apply."
    fi
    cr_unproved "anything beyond the preconditions: a dry run changes and checks nothing else"
    cr_finish
  fi

  NEXT="the code-only deploy (./deploy_to_aws.sh --target production), which syncs the preview base address onto the host, then CRED bash scripts/verify-host-env.sh --target production and bash scripts/verify-cutover-notice.sh --function --expect-notice, follow as their own steps"
  if (( UNDO )); then
    run_settings_stage "window undo" \
      "This takes the notice down: www and the apex, still on the legacy site, are untouched;
the edge function loses the notice and the window alarms come back." \
      "the code-only deploy (./deploy_to_aws.sh --target production) and verify-cutover-notice.sh --function --expect-live follow as their own steps" \
      set_plan_problems true "$ALARMS" "$MUST_ALARMS" '[]' "$(jlist "$EDGE_FUNCTION")" null -- \
      set_plan_problems false "$ALARMS" "$MUST_ALARMS" '[]' '[]' null -- \
      enable_cutover_notice=false
  fi
  if (( RETURNING )); then
    run_settings_stage "rehearsal return" \
      "This ends the launch rehearsal: the notice goes back up and the host's base address goes
back to preview at the deploy that follows; the window alarms are removed again." \
      "$NEXT" \
      set_plan_problems true "$(jlist "$SMOKE_URL_PARAM")" '[]' "$ALARMS" "$(jlist "$EDGE_FUNCTION" "$BASE_URL_PARAM")" null -- \
      set_plan_problems false "$(jlist "$SMOKE_URL_PARAM")" '[]' "$ALARMS" '[]' null -- \
      rehearse_launch_base_address=false enable_cutover_notice=true
  fi
  run_settings_stage "window state" \
    "This is the window state: the edge function carries the migration notice, which www and
the apex show once the record switch points them at the platform; until then they serve
the legacy site. Preview serves the platform, and the window alarms are removed until
launch." \
    "$NEXT" \
    set_plan_problems true "$(jlist "$SMOKE_URL_PARAM")" '[]' "$ALARMS" "$(jlist "$EDGE_FUNCTION")" null -- \
    set_plan_problems false "$(jlist "$SMOKE_URL_PARAM")" '[]' "$ALARMS" '[]' null -- \
    enable_cutover_notice=true
fi

# ── STAGE rehearsal ──────────────────────────────────────────────────────────

if [[ "$STAGE" == rehearsal ]]; then
  command -v jq >/dev/null || cr_die "jq is not installed; the rehearsal plan cannot be checked without it. Nothing was changed."
  STAGE_TMP="$(mktemp -d)"
  chmod 700 "$STAGE_TMP"
  cr_cleanup rm -rf "$STAGE_TMP"

  load_flags enable_platform_custom_domain enable_preview_record enable_legacy_mirror_records \
             enable_apex_alias_records enable_cutover_notice rehearse_launch_base_address enable_cutover_login_alarm
  echo ""
  refuse_launch_base_address
  require_flags true "the rehearsal starts from the window state" \
    enable_platform_custom_domain enable_preview_record enable_legacy_mirror_records
  require_flags false "the record switch has been made, and www's public records no longer reach the legacy site, so a rehearsal now would be the launch" \
    enable_apex_alias_records

  ALARMS="$(jlist "${WINDOW_ALARMS[@]}" "$WINDOW_LOGIN_ALARM")"
  MUST_ALARMS="${WINDOW_ALARMS[*]}"
  [[ "${FLAG[enable_cutover_login_alarm]}" == true ]] && MUST_ALARMS="${MUST_ALARMS} ${WINDOW_LOGIN_ALARM}"
  # shellcheck disable=SC2086 # the addresses hold no space
  MUST_ALARMS="$(jlist $MUST_ALARMS)"
  MAY_CREATE="$(jlist "${WINDOW_ALARMS[@]}" "$WINDOW_LOGIN_ALARM" "$SMOKE_URL_PARAM")"
  RESUME=0
  if [[ "${FLAG[enable_cutover_notice]}" == true && "${FLAG[rehearse_launch_base_address]}" == false ]]; then
    :
  elif [[ "${FLAG[enable_cutover_notice]}" == false && "${FLAG[rehearse_launch_base_address]}" == true ]]; then
    RESUME=1
    echo "The values file already holds the rehearsal settings."
  else
    cr_die "the notice reads ${FLAG[enable_cutover_notice]} and the rehearsal base address ${FLAG[rehearse_launch_base_address]}; the rehearsal starts from the window state (the notice on). Nothing was changed."
  fi

  if (( DRY_RUN )); then
    if (( RESUME )); then
      echo "The values file would not be changed; the plan would be checked and applied if still pending."
    else
      echo "Would set enable_cutover_notice to false and rehearse_launch_base_address to true, then plan, check, apply."
    fi
    cr_unproved "anything beyond the preconditions: a dry run changes and checks nothing else"
    cr_finish
  fi

  run_settings_stage "launch rehearsal" \
    "This is the launch dress rehearsal: the notice comes down and the host is given the www
base address at the deploy that follows, while www's public records still serve the legacy
site, so only testers reaching www through an edge address see the platform there. Mail
sent meanwhile links to www. Run it from the sitting, whose p2-9a0 and p2-9a read the
Turnstile hostnames and the drained outbox just before it." \
    "the code-only deploy (./deploy_to_aws.sh --target production), the walk on www through curl --resolve, and the return (this script's --stage window) follow as their own steps" \
    set_plan_problems true "$MAY_CREATE" "$MUST_ALARMS" '[]' "$(jlist "$EDGE_FUNCTION" "$BASE_URL_PARAM")" null -- \
    set_plan_problems false "$MAY_CREATE" "$MUST_ALARMS" '[]' '[]' null -- \
    enable_cutover_notice=false rehearse_launch_base_address=true
fi

# The platform's own address, from the tree: the distribution's cloudfront.net
# name while the custom domain is off. public_base_url is not used, because it
# becomes the preview address in the window state.
OUT_RC=0
PLATFORM_URL="$("$TF_BIN" -chdir="$TF_DIR" output -raw platform_url 2>/dev/null)" || OUT_RC=$?
if [[ "$OUT_RC" != 0 ]]; then
  cr_die "the read of terraform/${TARGET}'s platform_url output failed (exit ${OUT_RC}); nothing was changed."
fi
if [[ ! "$PLATFORM_URL" =~ ^https://[a-z0-9]+\.cloudfront\.net$ ]]; then
  cr_die "terraform/${TARGET}'s platform_url is not the distribution's own https://<id>.cloudfront.net address, so this is not pass 1; the archive's address past pass 1 is set by a later stage. Nothing was changed."
fi

FILE_FLAG="$(read_flag "$TFVARS_PATH")"
FILE_URL="$(read_url "$TFVARS_PATH")"
FILE_KEY="$(read_key_block "$TFVARS_PATH")"
echo "  enable_archive currently reads:       ${FILE_FLAG:-<absent; default false>}"
echo "  archive_platform_url currently reads: ${FILE_URL:-<absent>}"
echo "  archive_signing_public_key:           $([[ -n "$FILE_KEY" ]] && echo set || echo '<absent>')"
echo "  platform_url (the address to pin):    ${PLATFORM_URL}"
echo ""

# The key assignment exactly as the key script prints it, comments dropped.
WANTED_KEY=""
read_wanted_key() {
  local out rc=0
  out="$(bash "$KEY_CMD" "${KEY_ARGS[@]}" tfvars)" || rc=$?
  if [[ "$rc" != 0 ]]; then
    cr_die "provision-archive-signing-key.sh tfvars failed (exit ${rc}); nothing was changed."
  fi
  WANTED_KEY="$(sed -n '/^archive_signing_public_key[[:space:]]*=/,/^[[:space:]]*EOT[[:space:]]*$/p' <<<"$out")"
  if ! grep -q -- '-----BEGIN PUBLIC KEY-----' <<<"$WANTED_KEY"; then
    cr_die "provision-archive-signing-key.sh tfvars printed no public key assignment; nothing was changed."
  fi
}

VALUES_SET=0
if [[ -e "$PRIVATE_KEY" ]]; then
  read_wanted_key
  if [[ "$FILE_FLAG" == true && "$FILE_URL" == "$PLATFORM_URL" && "$FILE_KEY" == "$WANTED_KEY" ]]; then
    VALUES_SET=1
  fi
elif [[ "$FILE_FLAG" == true ]]; then
  cr_die "enable_archive is already true in the ${TARGET} values file, but this machine has no ${PRIVATE_KEY}: the key in the file and the edge cannot be checked without it. Run this from the machine that holds ${TARGET}'s signing key. Nothing was changed."
fi

# ── Dry run ──────────────────────────────────────────────────────────────────

if (( DRY_RUN )); then
  if (( VALUES_SET )); then
    echo "The values file already holds all three settings; it would not be changed."
  else
    [[ -e "$PRIVATE_KEY" ]] || echo "Would generate ${PRIVATE_KEY} with provision-archive-signing-key.sh."
    echo "Would set enable_archive = true, archive_platform_url = \"${PLATFORM_URL}\""
    echo "and archive_signing_public_key from provision-archive-signing-key.sh tfvars."
  fi
  echo "Would run, in order:"
  echo "  1. terraform plan at the current values (read-only; anything else pending stops here)"
  echo "  2. the values-file write (typed APPLY), then scripts/terraform-apply.sh --target ${TARGET}"
  echo "  3. provision-archive-signing-key.sh store, unless status already reports a match"
  echo "  4. scripts/verify-archive-edge.sh --target ${TARGET}"
  cr_unproved "anything: a dry run changes and checks nothing"
  cr_finish
fi

# ── Values and apply ─────────────────────────────────────────────────────────

NEED_APPLY=1
if (( VALUES_SET )); then
  echo "The values file already holds all three settings; leaving it alone."
  echo "Planning ${TARGET} read-only to see whether the state holds them too."
  plan_tree -lock=false
  case "$PLAN_RC" in
    0)
      echo "Nothing is pending: the archive base stack is already applied."
      NEED_APPLY=0
      ;;
    2)
      # A run that stopped between the write and the apply, or part way through
      # the apply. The pending plan is read rather than re-planned with the
      # archive off: once any of the archive is in the state, that plan would
      # have to destroy the protected bucket, and Terraform refuses it.
      grep -E '^Plan: ' <<<"$PLAN_OUT" || [[ $? == 1 ]]
      echo "Changes are pending; reading the plan to see whether all of them are the archive base stack."
      check_archive_resume_plan
      echo "Only the archive base stack is pending; applying it."
      ;;
    *)
      cr_error "the read-only plan of ${TARGET} failed (exit ${PLAN_RC}); nothing was applied"
      cr_unproved "the archive base stack on ${TARGET}: the state could not be read"
      cr_finish
      ;;
  esac
else
  # Planned at the current values first, before anything is generated or
  # written: a clean plan means the apply below carries this stage and nothing
  # else.
  echo "Planning ${TARGET} read-only at its current values, so the apply carries only this stage."
  plan_tree -lock=false
  case "$PLAN_RC" in
    0) echo "Nothing else is pending." ;;
    2) refuse_other_pending ;;
    *)
      cr_error "the read-only plan of ${TARGET} at its current values failed (exit ${PLAN_RC}); the values file is unchanged and nothing was applied"
      cr_unproved "the archive base stack on ${TARGET}: terraform could not plan the current values"
      cr_finish
      ;;
  esac

  if [[ ! -e "$PRIVATE_KEY" ]]; then
    echo "Generating ${TARGET}'s archive signing key."
    if ! bash "$KEY_CMD" "${KEY_ARGS[@]}" generate; then
      cr_die "provision-archive-signing-key.sh generate failed; the values file is unchanged and nothing was applied."
    fi
    read_wanted_key
  fi

  # The new file: the three settings taken out wherever they were, and set
  # once, where the first of them stood (or at the end of a file that sets
  # none of them). Every other line, comments included, is kept as it was.
  NEW_BLOCK="enable_archive = true
archive_platform_url = \"${PLATFORM_URL}\"
${WANTED_KEY}"
  NEW_CONTENT="$(NEW_BLOCK="$NEW_BLOCK" awk '
    function put() { if (!placed) { print ENVIRON["NEW_BLOCK"]; placed = 1 } }
    /^[ \t]*archive_signing_public_key[ \t]*=/ { put(); inside = ($0 ~ /<</); next }
    inside { if ($0 ~ /^[ \t]*EOT[ \t]*$/) inside = 0; next }
    /^[ \t]*(enable_archive|archive_platform_url)[ \t]*=/ { put(); next }
    { print }
    END { put() }
  ' "$TFVARS_PATH")"

  # The rewrite must have changed nothing but the three settings, and must
  # hold each of them once at the value wanted. A rewrite that lost a line
  # would be written over the only copy outside the vault, so it is refused.
  if [[ "$(strip_settings "$TFVARS_PATH")" != "$(strip_settings <(printf '%s\n' "$NEW_CONTENT"))" ]] \
     || [[ "$(read_flag <(printf '%s\n' "$NEW_CONTENT"))" != true ]] \
     || [[ "$(read_url <(printf '%s\n' "$NEW_CONTENT"))" != "$PLATFORM_URL" ]] \
     || [[ "$(read_key_block <(printf '%s\n' "$NEW_CONTENT"))" != "$WANTED_KEY" ]] \
     || [[ "$(grep -cE "$FLAG_PATTERN" <<<"$NEW_CONTENT")" != 1 ]] \
     || [[ "$(grep -cE "$URL_PATTERN" <<<"$NEW_CONTENT")" != 1 ]]; then
    cr_die "the rewrite of the archive settings did not come out as exactly those three settings changed; the values file is unchanged."
  fi

  # Planned with the new values before the file is touched, so anything
  # Terraform rejects at plan time (a validation, a precondition) stops the run
  # with the file as it was. The public key is public, so it may travel in argv.
  NEW_KEY_VALUE="$(sed -n '2,$p' <<<"$WANTED_KEY" | sed '$d' | sed 's/^  //')"
  echo "Planning ${TARGET} read-only with the archive settings before writing anything."
  plan_tree -lock=false -var enable_archive=true -var "archive_platform_url=${PLATFORM_URL}" \
    -var "archive_signing_public_key=${NEW_KEY_VALUE}"
  case "$PLAN_RC" in
    0|2) echo "The plan succeeded." ; echo "" ;;
    *)
      cr_error "the read-only plan of ${TARGET} with the archive settings failed (exit ${PLAN_RC}); the values file is unchanged and nothing was applied"
      cr_unproved "the archive base stack on ${TARGET}: terraform could not plan it"
      cr_finish
      ;;
  esac

  # Only the three settings' own lines, before and after: a full diff would
  # print the neighbouring lines as context, and those are operator addresses.
  echo "Values-file change in ${TFVARS_PATH} (the archive settings only):"
  {
    grep -E "$FLAG_PATTERN|$URL_PATTERN" "$TFVARS_PATH" || [[ $? == 1 ]]
    [[ -z "$FILE_KEY" ]] || printf '%s\n' "$FILE_KEY"
  } | sed 's/^/-/' | tfvars_mask /dev/stdin
  sed 's/^/+/' <<<"$NEW_BLOCK" | tfvars_mask /dev/stdin
  echo ""
  echo "Turning the archive on cannot be undone: the archive bucket is protected"
  echo "from destruction. Type APPLY to write this to the values file and apply ${TARGET}."
  if ! confirm_from_tty "Type APPLY to continue: " "APPLY"; then
    cr_die "Aborted: the values file is unchanged and nothing was applied."
  fi
  # Replaced atomically: the new file lands whole or not at all, and the link into the private checkout is kept.
  printf '%s\n' "$NEW_CONTENT" | tfvars_replace "$TFVARS_PATH"
  if [[ "$(read_flag "$TFVARS_PATH")" != true || "$(read_url "$TFVARS_PATH")" != "$PLATFORM_URL" \
        || "$(read_key_block "$TFVARS_PATH")" != "$WANTED_KEY" ]]; then
    cr_die "the archive settings did not read back from ${TFVARS_PATH} as written; nothing was applied."
  fi
  echo "  The three archive settings are written and read back."
  echo ""
fi

if (( NEED_APPLY )); then
  echo "== applying ${TARGET} =="
  # Run directly rather than through cr_run: on production it asks for a typed
  # APPLY on the terminal. Its own problems reach this report through the
  # closing report's nested mode.
  if ! bash "$APPLY_CMD" --target "$TARGET"; then
    cr_error "the values file holds the archive settings but the ${TARGET} apply did not land; re-run this command to finish it"
    cr_unproved "the archive base stack on ${TARGET}: the apply failed"
    cr_finish
  fi
  cr_proved "the archive base stack applied to ${TARGET} through scripts/terraform-apply.sh"
  echo ""
fi

# ── The private key and the edge ─────────────────────────────────────────────

key_matches() {
  local out
  out="$(bash "$KEY_CMD" "${KEY_ARGS[@]}" status 2>&1)" || return 1
  grep -qE '^[[:space:]]*match:[[:space:]]+yes' <<<"$out"
}

if key_matches; then
  echo "The stored signing key already matches the local one."
else
  echo "== storing ${TARGET}'s archive signing key =="
  if ! bash "$KEY_CMD" "${KEY_ARGS[@]}" store; then
    cr_error "provision-archive-signing-key.sh store failed; re-run this command to finish it"
    cr_unproved "the archive base stack on ${TARGET}: the private key is not stored"
    cr_finish
  fi
  if ! key_matches; then
    cr_error "after the store, provision-archive-signing-key.sh status does not report the stored key matching the local one"
    cr_unproved "the archive base stack on ${TARGET}: the stored key is unconfirmed"
    cr_finish
  fi
fi
cr_proved "the archive signing key in Parameter Store on ${TARGET} matches the local key"

echo ""
echo "== verifying the ${TARGET} archive edge =="
if ! bash "$VERIFY_CMD" --target "$TARGET"; then
  cr_error "scripts/verify-archive-edge.sh --target ${TARGET} did not pass; the archive is applied, but what it serves is not proved"
  cr_unproved "the ${TARGET} archive edge"
  cr_finish
fi
cr_proved "the ${TARGET} archive edge: gate page, unsigned refusal and signed access checked by verify-archive-edge.sh"
cr_unproved "access-log delivery, which can lag an hour: run scripts/verify-archive-edge.sh --target ${TARGET} --profile footbag-operator --check-logs later"
cr_finish
