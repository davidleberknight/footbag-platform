# shellcheck shell=bash
#
# scripts/lib/host-pin-preflight.sh -- compares the host's tools with the pinned
# versions in a session of its own, before a deploy sends its images.
#
# Why it exists: the deploy's host half refuses a host off its pins, but it runs
# after the images are loaded. A refused deploy then leaves the new images on
# the host, and the next restart runs the new code with the old settings. Run
# first, this check refuses while nothing has been sent, so a refused deploy has
# changed nothing the service runs. The host half keeps its own check, which
# holds the same rule at promotion.
#
# check_host_pins_before_images
#   One privileged session on the wire pattern: the sudo password, the four
#   pins as %q assignments, then the remote report library, the dnf listing
#   parser and the comparison, and a body that runs it. Each difference the
#   comparison prints is an error in the caller's closing report. Returns 0
#   when the host is on its pins, non-zero otherwise.
#
# Needs from the caller, already set: SUDO_PASS, SSH_OPTS, REMOTE,
# REMOTE_REPORT_LIB, DNF_PARSER_LIB, HOST_TOOL_VERSIONS_LIB, PIN_SQLITE_VERSION,
# PIN_DOCKER_ENGINE, PIN_COMPOSE_VERSION and PIN_AMAZON_LINUX_RELEASE, and
# scripts/lib/closing-report.sh loaded. It reaches no AWS.

_host_pin_session() {
  {
    printf '%s\n' "$SUDO_PASS"
    printf 'EXPECTED_SQLITE_VERSION=%q\n'       "$PIN_SQLITE_VERSION"
    printf 'EXPECTED_DOCKER_ENGINE=%q\n'        "$PIN_DOCKER_ENGINE"
    printf 'EXPECTED_COMPOSE_VERSION=%q\n'      "$PIN_COMPOSE_VERSION"
    printf 'EXPECTED_AMAZON_LINUX_RELEASE=%q\n' "$PIN_AMAZON_LINUX_RELEASE"
    cat "$REMOTE_REPORT_LIB" "$DNF_PARSER_LIB" "$HOST_TOOL_VERSIONS_LIB"
    printf '%s\n' \
      'host_tool_versions_match || exit 1' \
      'crr_finish'
  } | ssh "${SSH_OPTS[@]}" "$REMOTE" 'sudo -k -S -p "" bash'
}

check_host_pins_before_images() {
  echo "== Comparing ${REMOTE}'s tools with the pinned versions, before any image is sent..."
  # Marked only: the session carries the sudo password. The comparison's own
  # ERROR: lines are each an error in the closing report.
  cr_run_marked --errors '^[[:space:]]*ERROR:' "host tool versions on ${REMOTE}" -- _host_pin_session
}
