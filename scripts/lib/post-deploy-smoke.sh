#!/usr/bin/env bash
# shellcheck shell=bash
# post-deploy-smoke.sh — the smoke checks every deploy runs once the release is
# live, with each failed probe named in the deploy's closing report.
#
# Both deploy paths (the code deploy and the rebuild) run the same two checks,
# the route smoke and the security probes, and a deploy that reports only "the
# smoke failed" leaves the operator to find which probe in scrollback, which a
# sitting or a rollback rehearsal has often scrolled away by the time anyone
# reads it, and which nothing calling the deploy ever sees. So each check's
# output is kept as well as shown, and every line a check marks as failed
# (`  ✗  `) becomes its own error in the closing report, where a calling
# script's report collects it too.
#
# The smoke scripts print no secret: their failure lines carry statuses, header
# names and paths, and the anti-enumeration probe redacts anything
# address-shaped. That is what makes keeping their output safe.
#
# Needs scripts/lib/closing-report.sh sourced first, and REPO_ROOT set.

# post_deploy_smoke_address <base-url> <smoke-url>
#
# Prints the address the smoke checks read: the host's recorded smoke address
# when it records one, else its base address. They differ only while the host
# is given www before www reaches the platform (the launch dress rehearsal, and
# the launch's first step behind the migration notice), when smoking www would
# read the legacy site or the notice rather than the release just made live;
# the tree then gives preview, which serves the platform in both. Says on
# stderr when the two differ, so the operator sees which site was read.
post_deploy_smoke_address() {
  local base="$1" smoke="$2"
  # A host with no base address prints none, so the deploy still refuses it.
  if [[ -n "$base" && -n "$smoke" && "$smoke" != "$base" ]]; then
    echo "== The host is given ${base}, which does not reach the platform yet; the smoke reads ${smoke}, which does." >&2
    printf '%s\n' "$smoke"
  else
    printf '%s\n' "$base"
  fi
}

# run_post_deploy_smoke <base-url> <environment>
#
# Runs the route smoke, then the security probes, against the public address.
# Returns 0 when both pass. On a failure it records one error per failed probe
# and one naming the check, and returns 1; the caller decides how to stop.
run_post_deploy_smoke() {
  local url="$1" env="$2" out
  out="$(mktemp "${TMPDIR:-/tmp}/footbag-smoke.XXXXXX")"
  cr_cleanup rm -f -- "$out"

  echo "== Running smoke check against $url ..."
  if ! BASE_URL="$url" SMOKE_ENV="$env" bash "$REPO_ROOT/scripts/smoke-local.sh" | tee "$out"; then
    _post_deploy_smoke_failures "route smoke" "$out"
    cr_error "post-deploy smoke check failed against $url"
    return 1
  fi
  # Blocking security probes (auth gates, anti-enumeration equivalence, the
  # dev-harness environment contract). Same fail-hard stance as the route smoke.
  echo "== Running security smoke probes against $url ..."
  if ! BASE_URL="$url" SMOKE_ENV="$env" bash "$REPO_ROOT/scripts/smoke-security.sh" | tee "$out"; then
    _post_deploy_smoke_failures "security smoke" "$out"
    cr_error "security smoke probes failed against $url"
    return 1
  fi
  return 0
}

# One closing-report error per failed probe. A check that failed without
# marking any probe (it refused its arguments, say) still gets the caller's
# summary error, so grep finding no line here is an answer, not a failure.
_post_deploy_smoke_failures() {
  local check="$1" out="$2" line
  while IFS= read -r line; do
    cr_error "${check}: ${line#*✗  }"
  done < <(grep -F '  ✗  ' "$out" || [[ $? == 1 ]])
}
