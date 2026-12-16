#!/usr/bin/env bash
# scripts/lib/production-release-gate.sh -- the release rules for production, and
# whether a tree meets them.
#
# Sourced, never run. Only the IAM user footbag-operator deploys production; the
# FootbagDevTester job role reaches staging only, where either may deploy. Every
# path that ships code to production checks these rules before it touches a host:
# the entry point deploy_to_aws.sh, and the leaves it hands off to
# (scripts/deploy-code.sh, which scripts/deploy-migrate.sh runs as a child, and
# scripts/deploy-rebuild.sh) call production_release_gate_deploy.
# scripts/verify-production-release.sh asks the same question on demand, through
# production_release_gate_require, so an operator can see before a deploy whether
# it would be allowed.
#
# The test proof for a production release is continuous integration's green tick
# on the exact commit that ships. Continuous integration and the local run carry
# the same tests, so what ships is exactly what CI proved: a committed tree, on
# the canonical repository's main, whose CI aggregate check succeeded on every
# run. Anything less is refused, because nothing else records that its tests
# passed. Staging is held to none of this, and none of it is about staging.
#
# REFUSED, every one of them:
#   - SKIP_SMOKE=yes, which switches off the smoke check of the deployed site;
#   - FOOTBAG_SKIP_SCHEMA_DRIFT_CHECK or FOOTBAG_KEEP_DB_ACK_SCHEMA_DRIFT, which
#     ship code past the schema-drift check, and FOOTBAG_AUTO_KILL_DB_LOCK_HOLDERS,
#     which kills whatever holds the database lock without asking;
#   - a test seam variable set on a deploy (below);
#   - a working tree that is not clean, or whose state cannot be read;
#   - an origin other than the canonical repository, so a fork's main and a
#     fork's CI can never stand in for the real ones;
#   - a main that cannot be fetched, so where HEAD stands cannot be known;
#   - a HEAD that main does not contain;
#   - a CI aggregate check ("Type-check and test") that did not succeed on every
#     run of this commit: finished red, still running (but see below), or not
#     readable at all, as for an unpushed commit.
#
# WARNED, and allowed: a HEAD that is an earlier commit of main rather than its
# tip. That is a rollback to a commit CI already proved, the fastest safe answer
# to a bad release. The warning carries the staging-first reminder below, for
# that earlier commit.
#
# WARNED, and allowed, only before the release-candidate freeze: CI still
# running, or not started, on a pushed commit, while the production-live marker
# reads exactly "false" and the cutover log names no release-candidate tag in
# HEAD's history. Testing on production then does not wait for CI. Naming the
# first tag in the log ends it, because from the freeze every change takes CI
# finished green before it reaches production; setting the marker live ends it
# too. Neither has anything to switch back. A marker, a cutover log or tags that
# cannot be read count as live and as frozen. Red CI, or a CI result that cannot
# be read, is refused all the same. The Amazon Linux step, and a check asked
# with --ci-green (the launch sequence asks before the final member load), are
# held to finished CI throughout.
#
# Staging first, as a reminder and never as a check. No production script reads
# staging, because what staging runs is no evidence about the tree being
# released. What an operator owes production instead is to have deployed and
# proven the same commit and the same host versions on staging first, and
# nothing here can verify that, so every production deploy and every production
# host step prints production_staging_first_reminder above its typed APPLY (or,
# with no prompt, before it first touches the host).
#
# The host's tools are held to main's pins, not the commit's. The host's
# sqlite3, docker package, Compose plugin and Amazon Linux release are host
# state, stepped independently of any code release, so the version list a
# production host must match is the one at the tip of main:
# production_main_tool_pins reads it from the main the gate has just fetched.
# Held to the deployed commit's own list instead, a rollback to a commit from
# before the last host step would be refused against a host that is exactly
# where main says it should be.
#
# Every outside call runs non-interactively with a time limit: git never asks for
# a username or a key passphrase, and an offline machine is a refusal rather
# than a hang.
#
# TEST SEAM: FOOTBAG_GH_BIN replaces gh. It is honoured only when the caller
# passes --allow-seams (the standalone check, which its suite drives) and is
# never honoured on a deploy, so an exported variable can never make a deploy
# report a CI result it does not have.

# Which tag the cutover log records as the release candidate: the freeze begins
# when the first one is named.
# shellcheck source=scripts/lib/release-candidate.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/release-candidate.sh"

PRODUCTION_RELEASE_CI_CHECK="Type-check and test"
PRODUCTION_RELEASE_CANONICAL_SLUG="davidleberknight/footbag-platform"
PRODUCTION_RELEASE_TIMEOUT=60
PRODUCTION_STAGING_FIRST_REMINDER="Staging first: this commit and these host versions must already be deployed and proven on staging before production."

# production_staging_first_reminder
# Prints the staging-first reminder as a banner on stderr. Takes no arguments and
# reads nothing: the reminder is the same on every production path, whatever
# staging holds.
production_staging_first_reminder() {
  echo "" >&2
  echo "═══════════════════════════════════════════════════════════════" >&2
  echo "WARNING: ${PRODUCTION_STAGING_FIRST_REMINDER}" >&2
  echo "═══════════════════════════════════════════════════════════════" >&2
  echo "" >&2
}

# production_main_tool_pins <repo-root> <KEY>...
# Fills the associative array PRG_MAIN_PINS with each KEY's value in
# ops/tool-versions.env at the tip of main (refs/remotes/origin/main, which
# production_release_gate_deploy fetches), parsed with grep as the version-list
# reader parses the tree's copy, so no line of it runs as code. Returns 1, naming
# every key that is missing or still a placeholder, or when main's list cannot be
# read; the tree's own copy is never a fallback.
production_main_tool_pins() {
  local root="$1" list key line value bad=0
  shift
  declare -gA PRG_MAIN_PINS=()
  if ! list="$(git -C "$root" show refs/remotes/origin/main:ops/tool-versions.env 2>/dev/null)" || [[ -z "$list" ]]; then
    echo "ERROR: could not read ops/tool-versions.env at the tip of main (origin/main); a production host is held to main's pins." >&2
    return 1
  fi
  for key in "$@"; do
    line="$(grep -E "^${key}=" <<< "$list" | tail -1 || true)"
    value="${line#*=}"
    if [[ -z "$line" || -z "$value" || "$value" == *REPLACE_WITH_* ]]; then
      echo "ERROR: the version list at the tip of main has no real value for ${key}." >&2
      bad=1
      continue
    fi
    PRG_MAIN_PINS["$key"]="$value"
  done
  (( bad )) && return 1
  return 0
}

# _prg_slug <url> -- owner/repo from a GitHub remote URL, or empty.
_prg_slug() {
  printf '%s' "$1" | sed -nE 's#^(git@github\.com:|ssh://git@github\.com/|https://([^@/]+@)?github\.com/)([^/]+/[^/]+)$#\3#p' \
    | sed -E 's#/+$##; s#\.git$##'
}

# production_release_gate_require <repo-root> [--allow-seams] [--ci-green]
# The standalone question: would a production deploy of this tree be allowed?
# Prints every refusal with what to do about it and returns 1, or prints any
# warning and the pass line and returns 0.
production_release_gate_require() {
  _prg_collect "$@"
  _prg_report
}

# production_release_gate_deploy <repo-root>
# The form every production deploy runs: the same rules, with no test seam
# honoured. Returns 1 when any rule refuses, else 0.
production_release_gate_deploy() {
  _prg_collect "$1"
  _prg_report
}

_prg_report() {
  if (( ${#PRG_BLOCKERS[@]} > 0 )); then
    echo "ERROR: this tree may not ship to production:" >&2
    printf '  - %s\n' "${PRG_BLOCKERS[@]}" >&2
  fi
  if (( ${#PRG_WARNINGS[@]} > 0 )); then
    echo "WARNING:" >&2
    printf '  - %s\n' "${PRG_WARNINGS[@]}" >&2
  fi
  (( ${#PRG_BLOCKERS[@]} > 0 )) && return 1
  if (( PRG_CI_GREEN )); then
    echo "== Production release gate: clean, on main, CI green on every run for this commit." >&2
  else
    echo "== Production release gate: clean, on main; CI not finished, allowed before go-live." >&2
  fi
  return 0
}

# _prg_not_live
# Whether production is not live yet: the production-live marker reads exactly
# "false". Anything else, an unreadable marker included, is live.
_prg_not_live() {
  local value
  value="$(timeout "$PRODUCTION_RELEASE_TIMEOUT" aws ssm get-parameter \
    --name /footbag/production/app/production_live --region us-east-1 \
    --profile "${AWS_PROFILE:-footbag-operator}" \
    --query Parameter.Value --output text </dev/null 2>/dev/null)" || return 1
  [[ "$value" == "false" ]]
}

# _prg_freeze <repo-root>
# Prints why the release-candidate freeze holds this tree to finished CI, or
# nothing when it does not: the freeze holds once the cutover log names a tag
# that HEAD or a commit before it carries. A log or tags that cannot be read
# prove no freeze is absent, so they hold it too.
_prg_freeze() {
  local tag rc=0
  tag="$(rc_logged_tag "$1" "$1/footbag_private_repo/cutover/CUTOVER_LOG.md" --merged 2>/dev/null)" || rc=$?
  case "$rc" in
    0) printf 'the cutover log names the release-candidate tag %s, so from the freeze every production deploy waits for CI to finish green' "$tag" ;;
    1) ;;
    *) printf 'the cutover log or the tags could not be read, so the release-candidate freeze cannot be ruled out and this deploy waits for CI to finish green' ;;
  esac
}

# _prg_collect <repo-root> [--allow-seams] [--ci-green]
# Fills PRG_BLOCKERS with every rule that refuses, PRG_WARNINGS with the
# warnings, each with what to do about it, and PRG_CI_GREEN with 1 only when
# every run of the CI check succeeded. --ci-green holds the tree to finished CI
# whatever the marker reads. Reads only: it changes nothing anywhere, apart from
# fetching the canonical main into this repository's origin/main.
_prg_collect() {
  local root="$1" allow_seams=0 ci_green_only=0 ci_read=0 unfinished=""
  shift
  while (( $# )); do
    case "$1" in
      --allow-seams) allow_seams=1 ;;
      --ci-green)    ci_green_only=1 ;;
    esac
    shift
  done
  # Stepping the host's operating system holds its pin to a commit CI proved,
  # and says so, so it waits for CI even before go-live.
  [[ "${0##*/}" == "step-amazon-linux.sh" ]] && ci_green_only=1
  PRG_BLOCKERS=()
  PRG_WARNINGS=()
  PRG_CI_GREEN=0
  local blockers=() warnings=() head main slug status_out
  local gh_bin=gh runs

  if [[ -n "${FOOTBAG_GH_BIN:-}" ]]; then
    if (( allow_seams == 0 )); then
      blockers+=("FOOTBAG_GH_BIN is set; test seams are never honoured on a production deploy (unset it)")
    else
      echo "TEST SEAM: FOOTBAG_GH_BIN=${FOOTBAG_GH_BIN}; this run proves nothing about the real estate." >&2
      gh_bin="$FOOTBAG_GH_BIN"
    fi
  fi

  echo "== Production release gate: checking this tree may ship to production ..." >&2
  export GIT_TERMINAL_PROMPT=0
  export GIT_SSH_COMMAND="ssh -o BatchMode=yes"

  # Each switches off a step that protects what the public is served.
  [[ "${SKIP_SMOKE:-no}" == "yes" ]] \
    && blockers+=("SKIP_SMOKE=yes: a production deploy always smoke-checks production once it is deployed; unset it")
  # Refused whatever value they carry: each one switches off a safety step of the
  # deploy, and an unexpected value is no reason to guess it means "off".
  [[ -n "${FOOTBAG_SKIP_SCHEMA_DRIFT_CHECK:-}" ]] \
    && blockers+=("FOOTBAG_SKIP_SCHEMA_DRIFT_CHECK is set: a production deploy never skips the schema-drift check; unset it")
  [[ -n "${FOOTBAG_KEEP_DB_ACK_SCHEMA_DRIFT:-}" ]] \
    && blockers+=("FOOTBAG_KEEP_DB_ACK_SCHEMA_DRIFT is set: a production deploy never ships code past a schema drift; unset it and resolve the drift")
  [[ -n "${FOOTBAG_AUTO_KILL_DB_LOCK_HOLDERS:-}" ]] \
    && blockers+=("FOOTBAG_AUTO_KILL_DB_LOCK_HOLDERS is set: a production deploy never kills what holds the database lock without asking; unset it")

  # Uncommitted changes would ship bytes no test has seen.
  if ! status_out="$(git -C "$root" status --porcelain </dev/null 2>/dev/null)"; then
    blockers+=("the working tree's state could not be read (git status failed)")
  elif [[ -n "$status_out" ]]; then
    blockers+=("the working tree is not clean; commit and push the change, let CI pass, and deploy that commit")
  fi

  head="$(git -C "$root" rev-parse HEAD 2>/dev/null || true)"
  slug="$(_prg_slug "$(git -C "$root" config --get remote.origin.url 2>/dev/null || true)")"
  if [[ "$slug" != "$PRODUCTION_RELEASE_CANONICAL_SLUG" ]]; then
    blockers+=("origin is '${slug:-unrecognised}', not ${PRODUCTION_RELEASE_CANONICAL_SLUG}; production ships only from the canonical repository")
  elif ! timeout "$PRODUCTION_RELEASE_TIMEOUT" git -C "$root" fetch --quiet origin \
         '+refs/heads/main:refs/remotes/origin/main' </dev/null 2>/dev/null; then
    blockers+=("could not fetch main from ${PRODUCTION_RELEASE_CANONICAL_SLUG}, so whether HEAD is on main cannot be checked; check the network and re-run")
  else
    main="$(git -C "$root" rev-parse refs/remotes/origin/main 2>/dev/null || true)"
    if [[ -z "$head" ]]; then
      blockers+=("HEAD could not be read")
    elif [[ "$head" == "$main" ]]; then
      :
    elif git -C "$root" merge-base --is-ancestor "$head" refs/remotes/origin/main </dev/null 2>/dev/null; then
      warnings+=("HEAD (${head:0:12}) is an earlier commit of main, not its tip (${main:0:12}); this deploy rolls production back to it. ${PRODUCTION_STAGING_FIRST_REMINDER}")
    else
      blockers+=("HEAD (${head:0:12}) is not on main (${main:0:12}); push the change to main, let CI pass, and deploy that commit")
    fi
  fi

  # Every run of the aggregate check on this commit (a push and a pull request can
  # each produce one) must have succeeded, and at least one must exist.
  runs=""
  if [[ -n "$head" && "$slug" == "$PRODUCTION_RELEASE_CANONICAL_SLUG" ]] \
    && runs="$(timeout "$PRODUCTION_RELEASE_TIMEOUT" "$gh_bin" api "repos/${slug}/commits/${head}/check-runs" --paginate \
      --jq ".check_runs[] | select(.name == \"${PRODUCTION_RELEASE_CI_CHECK}\") | (.conclusion // \"in_progress\")" \
      </dev/null 2>/dev/null)"; then
    ci_read=1
  fi
  if (( ci_read == 0 )); then
    unfinished="the CI check \"${PRODUCTION_RELEASE_CI_CHECK}\" for ${head:0:12} could not be read (gh not signed in, or an unpushed commit)"
  elif [[ -z "$runs" ]]; then
    unfinished="the CI check \"${PRODUCTION_RELEASE_CI_CHECK}\" for ${head:0:12} could not be read (no run for this commit, such as an unpushed one)"
  elif grep -qvxE 'success|in_progress' <<< "$runs"; then
    blockers+=("the CI check \"${PRODUCTION_RELEASE_CI_CHECK}\" for ${head:0:12} finished red ($(sort -u <<< "$runs" | paste -sd, -)); fix what failed, push, and let CI pass")
  elif grep -qvx 'success' <<< "$runs"; then
    unfinished="the CI check \"${PRODUCTION_RELEASE_CI_CHECK}\" for ${head:0:12} is not green on every run yet ($(sort -u <<< "$runs" | paste -sd, -)); wait for it to finish green"
  else
    PRG_CI_GREEN=1
  fi
  if [[ -n "$unfinished" ]]; then
    local freeze=""
    (( ci_read && ! ci_green_only )) && freeze="$(_prg_freeze "$root")"
    if (( ci_read && ! ci_green_only )) && [[ -z "$freeze" ]] && _prg_not_live; then
      warnings+=("the CI check \"${PRODUCTION_RELEASE_CI_CHECK}\" has not finished for ${head:0:12}; production is not live yet and no release-candidate tag is logged, so this deploy may go on without it")
    else
      blockers+=("${unfinished}${freeze:+; ${freeze}}")
    fi
  fi

  # Once production is live, every release carries the frozen schema baseline
  # CI replays migrations from, so a schema change without a migration cannot
  # pass CI. The tree is clean by now, so the file read is HEAD's. Before the
  # freeze there is none and the marker reads "false"; the marker is read only
  # when the file is missing, and anything but exactly "false" refuses.
  if [[ ! -f "${root}/database/baseline-schema.sql" ]]; then
    if ! _prg_not_live; then
      blockers+=("this tree has no database/baseline-schema.sql and the production-live marker does not read exactly \"false\"; once production is live every release carries the frozen schema baseline, so deploy a commit that has it")
    fi
  fi

  PRG_BLOCKERS=(${blockers[@]+"${blockers[@]}"})
  PRG_WARNINGS=(${warnings[@]+"${warnings[@]}"})
  return 0
}
