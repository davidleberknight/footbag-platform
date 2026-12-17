#!/usr/bin/env bash
# maintenance-page-check.sh
#
# Whether the distribution is serving the planned-maintenance window or the
# platform, read through CloudFront the way a visitor meets it. Sourced by the
# two scripts that turn the window on and off: the rehearsal, which raises and
# lowers it in one run, and the gate setter, which raises it for an incident and
# lowers it afterwards. One check for both, so the two cannot disagree on what a
# raised window looks like. The origin-failure rehearsal sources it too: it
# reads the same page through an origin that is down rather than a raised
# window, which the distribution answers the same way.
#
# Status and body are read together. Status alone is not the outcome: an empty
# bucket answers 403 and CloudFront hands that status straight to the viewer,
# and a window that served the storage service's XML would still have a 5xx in
# it. The page's own URL has to keep answering while the window is up, because
# the custom-error routing resolves against it.
#
# The caller defines mpc_pass and mpc_fail after sourcing to count or report the
# results its own way; the defaults print the line and, for a failure, record
# it in the closing report.

# Page paths, chosen to span the routing rather than repeat it: the site root,
# a top-level section, and a deep path. Asset and health prefixes are absent:
# they ride ordered behaviours the flag does not touch, so including them would
# assert the opposite of the contract.
MPC_PAGE_PATHS=(/ /events /freestyle/tricks)
MPC_PAGE_PATH="/maintenance.html"

mpc_pass() { printf '  ok    %s\n' "$1"; }
mpc_fail() { printf '  FAIL  %s\n' "$1"; cr_error "$1"; }

# mpc_page_marker <repo-root>
# Sets MPC_PAGE_MARKER to the committed page's heading, so a reworded page
# cannot leave the check asserting text that no longer exists. Both trees place
# the one page file kept in the production tree. Returns 1, saying why, when
# there is no heading to read.
mpc_page_marker() {
  local source="$1/terraform/production/maintenance-page/maintenance.html"
  MPC_PAGE_MARKER=""
  if [[ ! -f "$source" ]]; then
    echo "no page source at ${source}" >&2
    return 1
  fi
  MPC_PAGE_MARKER="$(sed -n 's/.*<h1>\(.*\)<\/h1>.*/\1/p' "$source" | head -1)"
  if [[ -z "$MPC_PAGE_MARKER" ]]; then
    echo "could not read a heading out of ${source} to verify against" >&2
    return 1
  fi
}

# A request that fails outright reads as status 000, which the expectation then
# reports; the body of such a request is empty.
mpc_status() {
  "$1" -s -o /dev/null -w '%{http_code}' --max-time 20 "https://$2$3" 2>/dev/null || echo "000"
}
mpc_body() {
  "$1" -s --max-time 20 "https://$2$3" 2>/dev/null
}

# mpc_verify <curl-bin> <domain> <up|down>
# up: every page path answers 503 carrying the page heading, and the page's own
# URL answers 200. down: every page path answers 200. Calls mpc_pass or
# mpc_fail once per expectation; returns 1 when any failed. Needs
# MPC_PAGE_MARKER set for up.
mpc_verify() {
  local curl_bin="$1" domain="$2" want="$3" p status body failed=0
  for p in "${MPC_PAGE_PATHS[@]}"; do
    status="$(mpc_status "$curl_bin" "$domain" "$p")"
    if [[ "$want" == up ]]; then
      body="$(mpc_body "$curl_bin" "$domain" "$p")" || body=""
      if [[ "$status" != "503" ]]; then
        mpc_fail "$p: expected 503 while the window is up, got $status"; failed=1
      elif [[ -z "${MPC_PAGE_MARKER:-}" || "$body" != *"$MPC_PAGE_MARKER"* ]]; then
        mpc_fail "$p: 503 but not the branded page; the body does not carry the page heading"; failed=1
      else
        mpc_pass "$p: 503 carrying the maintenance page"
      fi
    elif [[ "$status" == "200" ]]; then
      mpc_pass "$p: 200, serving the platform again"
    else
      mpc_fail "$p: expected 200 after the window, got $status"; failed=1
    fi
  done
  if [[ "$want" == up ]]; then
    status="$(mpc_status "$curl_bin" "$domain" "$MPC_PAGE_PATH")"
    if [[ "$status" == "200" ]]; then
      mpc_pass "$MPC_PAGE_PATH: still 200 while the window is up"
    else
      mpc_fail "$MPC_PAGE_PATH: expected 200 while the window is up, got $status"; failed=1
    fi
  fi
  return "$failed"
}
