#!/usr/bin/env bash
# shellcheck shell=bash
# stack-readiness-remote.sh -- has the application stack come up, and what to do
# when it has not.
#
# Sent on the stream ahead of every remote half that starts the stack, so all
# of them judge readiness the same way and wait the same time. Defines
# functions and their defaults; runs nothing.
#
# Ready means all three hold together: footbag.service is active, every
# container compose lists is running with its healthcheck passed (a container
# with no healthcheck counts once it runs), and the application answers its
# readiness route from inside the web container. The probe runs inside the
# container because nginx refuses any request without the origin-verify header,
# and a host-side probe could only send it by putting the secret on a command
# line.
#
# A container that has exited or died, or that its healthcheck has judged
# unhealthy, is a verdict at once: waiting longer cannot change it. Anything
# still settling is waited on up to one bound. The bound outlasts the slowest
# healthcheck's own verdict (the web container's: a 120 s start period and three
# checks 10 s apart, each allowed 5 s, 165 s) by half again, so a crash-looping
# container is judged by its healthcheck before the wait gives up. Reaching the
# bound is undecided, not a container's failure, and the caller says so.
#
# Every compose call is bounded on its own, so a Docker daemon that stops
# answering cannot hold the wait, and the ssh session it runs in, open past the
# bound. Every call reads /dev/null: the stream this library arrives on is the
# remote shell's stdin, and `compose exec -T` would otherwise forward the rest of
# the script into the container and end the run early with a clean exit.
#
# One container may be down on purpose. The crash-loop breaker trips a worker
# or image processor that keeps failing and keeps that container alone stopped,
# through deploys and reboots, while the rest of the site serves; the unit's
# start stops it again after compose brings it up. So the container its trip
# marker names is left out of the verdict when, and only when, it is the worker
# or the image processor: the stack is ready without it, with one warning
# naming it and the command that clears the trip. A trip of web or nginx, or a
# marker that names nothing readable, is never left out, because the site cannot
# serve without them and the breaker holds the whole site down for those.
#
# The caller sets STACK_COMPOSE to the compose command words for its host
# (docker compose with its env file and compose files). READINESS_BOUND_SECS,
# READINESS_NEAR_SECS, READINESS_POLL_SECS, READINESS_PROBE_SECS and
# READINESS_STOP_SECS are overridable for the tests. The stop's own bound allows each container its
# 30-second grace period and the daemon time to answer. STACK_BREAKER_MARKER is
# the test seam for the trip marker's path, which is the breaker's state
# directory (the monitor unit's StateDirectory=) and the marker's name.

READINESS_BOUND_SECS="${READINESS_BOUND_SECS:-270}"
# A start that takes four fifths of the bound or more is ready, but close
# enough that a slightly slower host would have been stopped as undecided, so
# it is a warning naming the time: the bound wants raising before that day.
READINESS_NEAR_SECS="${READINESS_NEAR_SECS:-$(( READINESS_BOUND_SECS * 4 / 5 ))}"
READINESS_POLL_SECS="${READINESS_POLL_SECS:-2}"
READINESS_PROBE_SECS="${READINESS_PROBE_SECS:-10}"
READINESS_STOP_SECS="${READINESS_STOP_SECS:-60}"
STACK_READY_REASON=""
if [[ -n "${STACK_BREAKER_MARKER:-}" ]]; then
  echo "stack-readiness: test seam STACK_BREAKER_MARKER in use: ${STACK_BREAKER_MARKER}" >&2
fi
STACK_BREAKER_MARKER="${STACK_BREAKER_MARKER:-/var/lib/footbag-container-monitor/crash-loop-tripped}"

# stack_held_service
#
# Prints the container the crash-loop breaker holds down on its own, worker or
# image, or nothing: no marker, an unreadable one, or a trip of web or nginx.
stack_held_service() {
  [[ -r "$STACK_BREAKER_MARKER" ]] || return 0
  local svc=""
  svc="$(sed -n 's/^container=//p' "$STACK_BREAKER_MARKER" 2>/dev/null | tail -n 1)"
  case "$svc" in
    worker|image) echo "$svc" ;;
  esac
  return 0
}

# This host's environment where the host env file records it, for a command an
# operator is told to run.
stack_env_name() {
  local env_name="${FOOTBAG_ENV:-}"
  if [[ -z "$env_name" && -r /srv/footbag/env ]]; then
    env_name="$(sed -n 's/^FOOTBAG_ENV=//p' /srv/footbag/env | tail -n 1)"
  fi
  echo "${env_name:-<environment>}"
}

# The command that clears a trip.
stack_clear_command() {
  echo "bash scripts/crash-loop-host.sh --target $(stack_env_name) --clear"
}

# stack_wait_ready
#
# Returns 0 once the stack is ready, saying on stderr how long that took
# against the bound; 1 as soon as a container has failed, with
# STACK_READY_REASON naming it; 2 when the bound is reached first, with
# STACK_READY_REASON saying what was still missing.
stack_wait_ready() {
  local began=$SECONDS deadline=$(( SECONDS + READINESS_BOUND_SECS )) listing svc state health missing held
  STACK_READY_REASON=""
  while :; do
    missing=""
    # Read on every poll: the breaker can trip a container while the stack starts.
    held="$(stack_held_service)"
    if ! systemctl is-active --quiet footbag.service; then
      missing="the unit is not active"
    elif ! listing="$(timeout "$READINESS_PROBE_SECS" "${STACK_COMPOSE[@]}" \
          ps --all --format '{{.Service}} {{.State}} {{.Health}}' 2>/dev/null </dev/null)" \
        || [[ -z "$listing" ]]; then
      missing="compose did not list the containers"
    else
      while read -r svc state health; do
        [[ -n "$svc" ]] || continue
        [[ -n "$held" && "$svc" == "$held" ]] && continue
        if [[ "$state" == "exited" || "$state" == "dead" || "$health" == "unhealthy" ]]; then
          STACK_READY_REASON="container ${svc} is ${state}${health:+ (${health})}"
          return 1
        fi
        if [[ -z "$missing" && ( "$state" != "running" || ( -n "$health" && "$health" != "healthy" ) ) ]]; then
          missing="container ${svc} is still starting"
        fi
      done <<<"$listing"
      if [[ -z "$missing" ]]; then
        if timeout "$READINESS_PROBE_SECS" "${STACK_COMPOSE[@]}" exec -T web \
            wget -qO- --timeout=3 http://localhost:3000/health/ready >/dev/null 2>&1 </dev/null; then
          local took=$(( SECONDS - began ))
          echo "    stack ready after ${took}s (bound ${READINESS_BOUND_SECS}s)" >&2
          if (( took >= READINESS_NEAR_SECS )); then
            crr_warn "the stack took ${took}s to become ready, close to the ${READINESS_BOUND_SECS}s bound a slower start is stopped at; raise READINESS_BOUND_SECS in scripts/lib/stack-readiness-remote.sh before it is reached"
          fi
          if [[ -n "$held" ]]; then
            crr_warn "the ${held} container is held down by the crash-loop breaker, so the site is up without it; once the cause is fixed: $(stack_clear_command)"
          fi
          return 0
        fi
        missing="the readiness route did not answer"
      fi
    fi
    if (( SECONDS + READINESS_POLL_SECS > deadline )); then
      STACK_READY_REASON="not ready after ${READINESS_BOUND_SECS}s; ${missing}"
      return 2
    fi
    sleep "$READINESS_POLL_SECS"
  done
}

# stack_stop_failed
#
# After a start that failed or never became ready: names each container that is
# not running and healthy, so the report says which one to look at, then stops
# the stack. Every service carries restart: unless-stopped, so a container that
# cannot come up would otherwise be restarted without limit, holding a small
# host's CPU and memory while the site is down anyway. Stop, not down, keeps
# each container and its log for the operator to read, unless the site service
# itself took the containers down after its start failed, so the report names the
# read of the shipped lines beside the read on the host; the site serves the
# maintenance page and the container monitor keeps reporting the stack
# unhealthy until it is fixed. Reports through closing-report-remote.sh, which
# the caller sends ahead of this library.
stack_stop_failed() {
  local listing="" svc state health out="" held="" env_name
  env_name="$(stack_env_name)"
  held="$(stack_held_service)"
  listing="$(timeout "$READINESS_PROBE_SECS" "${STACK_COMPOSE[@]}" \
      ps --all --format '{{.Service}} {{.State}} {{.Health}}' 2>&1 </dev/null)" || listing=""
  if [[ -z "$listing" ]]; then
    crr_error "compose lists no containers at all after the failed start; what they logged: bash scripts/search-logs.sh --target ${env_name} --problems --hours 1"
  else
    while read -r svc state health; do
      [[ -n "$svc" ]] || continue
      # Down on purpose, so not a cause of the failed start.
      [[ -n "$held" && "$svc" == "$held" ]] && continue
      if [[ "$state" != "running" || ( -n "$health" && "$health" != "healthy" ) ]]; then
        crr_error "container ${svc} is ${state}${health:+ (${health})}; its log: bash scripts/host-diagnostics.sh --target ${env_name} ${svc}-logs, or once the container is gone: bash scripts/search-logs.sh --target ${env_name} --service ${svc}"
      fi
    done <<<"$listing"
  fi
  echo "== Stopping the stack so a failing container is not restarted without limit" >&2
  if ! out="$(timeout "$READINESS_STOP_SECS" "${STACK_COMPOSE[@]}" stop --timeout 30 2>&1 </dev/null)"; then
    crr_error "stopping the stack after the failed start failed, so Docker may still be restarting a container: ${out##*$'\n'}"
  fi
}
