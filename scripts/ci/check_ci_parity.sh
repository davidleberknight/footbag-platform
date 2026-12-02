#!/usr/bin/env bash
# check_ci_parity.sh
#
# Every job the continuous-integration workflow runs, and every command its steps
# invoke, is either reachable from the local runner or named here as one that
# never can be. Anything in neither fails this check, as does a drift between the
# mapping here and the runner's own list of the gates whose absence makes a run
# refuse to call itself green.
#
# WHY THIS EXISTS.
#
# What gets verified is written down twice, once in the workflow and once in the
# local runner's gate sequence, and nothing held the two together. They drifted:
# the runner's own header said three workflow jobs had no local counterpart when
# there were four, and the hook-fixture job had no local gate at all. Drift of
# that shape is invisible in the direction that matters, because the local run
# stays green while covering less than the reader believes, and the first sign is
# a red push.
#
# Two later holes had the same shape. The mapping for the two database jobs
# pointed at a literal that resolved whatever the clean room contained, so the
# clean room could have stopped running the loader with this check still passing.
# And the runner keeps its own list of the gates that stand for a push-gate job,
# which is this mapping written a second time with nothing holding the two
# together, so a job mapped here but missing there is one whose absence a local
# run does not notice.
#
# A job may also run several steps, and a mapping is keyed by job. A step added
# to a job that already has a gate inherits that gate's mapping and is covered by
# nothing, so the scan also reads what the workflow actually invokes.
#
# The exclusions below are deliberate and each carries its reason. Adding a name
# to that list is a decision to accept that a local run cannot speak for that
# job; it is not a way to quiet this check.
set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
WORKFLOW="${REPO_ROOT}/.github/workflows/ci.yml"
RUNNER="${REPO_ROOT}/run_all_tests.sh"
CLEAN_ROOM="${REPO_ROOT}/scripts/ci/run_clean_room.sh"

for f in "$WORKFLOW" "$RUNNER" "$CLEAN_ROOM"; do
  [[ -f "$f" ]] || { echo "  FAIL: missing $f" >&2; exit 1; }
done

# Workflow job -> the local gate that speaks for it. A job whose value is one of
# the EXCLUDED_* markers is one no workstation can run.
declare -A COVERED_BY=(
  [typecheck]="build"
  [lint]="lint"
  [dependency-audit]="EXCLUDED: report-only and read from the live registry, so CI reports it on every push and the runner runs it on request (--audit) before a production deploy"
  [secret-scan]="secret-scan"
  [conventions]="conventions"
  [harness]="harness"
  [coverage]="coverage"
  [e2e]="e2e"
  [rendered-style]="e2e"
  [security-probes]="security-probes"
  [terraform]="terraform"
  [codeql]="EXCLUDED: static analysis runs on GitHub's infrastructure and has no local form"
  [dependency-review]="EXCLUDED: a pull-request-only GitHub action with no local form"
  [ci-complete]="EXCLUDED: an aggregate of the jobs above, not a check of its own"
)

# Job ids are the two-space-indented keys under `jobs:`. Anything deeper belongs
# to a job's body.
mapfile -t JOBS < <(sed -n '/^jobs:/,$p' "$WORKFLOW" | grep -E '^  [a-z0-9_-]+:$' | tr -d ' :')

if (( ${#JOBS[@]} == 0 )); then
  echo "  FAIL: parsed no jobs from ${WORKFLOW}; the parser and the workflow have diverged." >&2
  exit 1
fi

# Held as one string so every lookup below reads a here-string. Piping a writer
# into `grep -q` is what this tree has already been bitten by: the early exit
# closes the pipe, the writer dies on SIGPIPE, and under pipefail that death is
# the pipeline's status, so a match reads as a miss. Which lookups it hits
# depends on timing, so the check passes on one machine and fails on another
# against identical bytes.
JOBS_LIST="$(printf '%s\n' "${JOBS[@]}")"

# Gate labels the local runner and the clean room actually register.
#
# Nothing is added to this list by hand. A literal appended here is a label that
# resolves whatever the runners contain, so every mapping onto it passes against
# an empty file: the two database jobs were mapped onto a constant `clean-room`
# and could not have failed if the clean room had stopped running them. A label
# earns its place by being registered in one of the two files, or the mapping
# that names it is not evidence of anything.
#
# The runner registers a gate with run_gate, or with checkout_gate for one the
# clean room takes over in the bare run; both schedule it in every other mode.
RUNNER_GATE_RE='^\s*(run_gate|checkout_gate) +[a-z0-9-]+'
ROOM_GATES="$(grep -oE '^\s*gate +[a-z0-9-]+' "$CLEAN_ROOM" | awk '{print $2}')"
LOCAL_GATES="$(grep -oE "$RUNNER_GATE_RE" "$RUNNER" | awk '{print $2}'; printf '%s\n' "$ROOM_GATES")"

violations=0
for job in "${JOBS[@]}"; do
  mapping="${COVERED_BY[$job]:-}"
  if [[ -z "$mapping" ]]; then
    echo "  FAIL: workflow job '${job}' has no local gate and is not listed as one that cannot have one." >&2
    echo "        Add a gate to run_all_tests.sh or scripts/ci/run_clean_room.sh, or record why it is impossible." >&2
    violations=$((violations + 1))
    continue
  fi
  [[ "$mapping" == EXCLUDED:* ]] && continue
  if ! grep -qx "$mapping" <<< "$LOCAL_GATES"; then
    echo "  FAIL: workflow job '${job}' claims local gate '${mapping}', which no runner registers." >&2
    violations=$((violations + 1))
  fi
done

# The reverse direction: a mapping naming a job the workflow no longer has is a
# stale entry that would otherwise sit here looking like coverage.
for job in "${!COVERED_BY[@]}"; do
  if ! grep -qx "$job" <<<"$JOBS_LIST"; then
    echo "  FAIL: '${job}' is mapped here but is no longer a job in ${WORKFLOW}." >&2
    violations=$((violations + 1))
  fi
done

# =============================================================================
# The same assertion for the fast pre-commit gate.
#
# The check above binds the workflow to the full runner. It does not bind the
# workflow to `npm run test:quick`, which is the gate the rules and the
# onboarding guide actually tell an author to run before committing, and which
# for a long time was build, lint, conventions and vitest. A secret-scan failure
# therefore could not be seen locally by anyone following the documented loop,
# and was first visible as a red push. That is the same drift this file was
# written to stop, one entry point over.
#
# The fast loop has one home: test:quick is exactly the runner's --quick mode,
# and the runner declares the gates that mode schedules in QUICK_GATES (its own
# suite proves the mode schedules exactly that list). So a job here is either
# carried by a gate on that list or carries the reason it cannot be. The bar for
# the fast loop is stricter than for the full runner: a gate belongs here only if
# it is quick and needs nothing beyond the checkout, because a slow or flaky gate
# in the pre-commit path gets skipped by hand, which is worse than not claiming it.
# =============================================================================

PACKAGE_JSON="${REPO_ROOT}/package.json"
[[ -f "$PACKAGE_JSON" ]] || { echo "  FAIL: missing $PACKAGE_JSON" >&2; exit 1; }

QUICK_SCRIPT="$(jq -r '.scripts["test:quick"] // empty' "$PACKAGE_JSON")"
if [[ -z "$QUICK_SCRIPT" ]]; then
  echo "  FAIL: package.json declares no test:quick script, which the rules name as the pre-commit gate." >&2
  exit 1
fi
if [[ "$QUICK_SCRIPT" != "./run_all_tests.sh --quick" ]]; then
  echo "  FAIL: test:quick must be exactly ./run_all_tests.sh --quick, so the fast loop's gate list" >&2
  echo "        has one home; it is '${QUICK_SCRIPT}'." >&2
  violations=$((violations + 1))
fi

QUICK_LINE="$(grep -E '^QUICK_GATES=' "$RUNNER" || true)"
if [[ -z "$QUICK_LINE" ]]; then
  echo "  FAIL: ${RUNNER} declares no QUICK_GATES, so what the fast loop carries cannot be checked." >&2
  violations=$((violations + 1))
  QUICK_LIST=""
else
  QUICK_LIST="$(sed -E 's/^QUICK_GATES="([^"]*)".*/\1/' <<<"$QUICK_LINE" | tr ' ' '\n' | grep -v '^$' || true)"
fi

# Workflow job -> the quick-mode gate that speaks for it.
declare -A QUICK_COVERED_BY=(
  [typecheck]="build"
  [lint]="lint"
  [conventions]="conventions"
  [secret-scan]="secret-scan"
  [harness]="harness"
  [dependency-audit]="EXCLUDED: needs a live call to the registry audit endpoint, so a network hiccup would block every commit"
  [coverage]="EXCLUDED: re-runs the whole instrumented suite, minutes on top of a loop with a sub-two-minute target"
  [e2e]="EXCLUDED: needs browsers and a running stack"
  [rendered-style]="EXCLUDED: needs browsers and a running stack, and renders every page view twice"
  [security-probes]="EXCLUDED: needs a running stack"
  [terraform]="EXCLUDED: needs the terraform binary"
  [codeql]="EXCLUDED: static analysis runs on GitHub's infrastructure and has no local form"
  [dependency-review]="EXCLUDED: a pull-request-only GitHub action with no local form"
  [ci-complete]="EXCLUDED: an aggregate of the jobs above, not a check of its own"
)

for job in "${JOBS[@]}"; do
  mapping="${QUICK_COVERED_BY[$job]:-}"
  if [[ -z "$mapping" ]]; then
    echo "  FAIL: workflow job '${job}' is not reachable from test:quick and is not listed as one that cannot be." >&2
    echo "        Add its gate to QUICK_GATES in ${RUNNER}, or record why the fast loop cannot carry it." >&2
    violations=$((violations + 1))
    continue
  fi
  [[ "$mapping" == EXCLUDED:* ]] && continue
  if ! grep -qx "$mapping" <<<"$QUICK_LIST"; then
    echo "  FAIL: workflow job '${job}' claims the quick mode carries it via '${mapping}', which QUICK_GATES does not list." >&2
    violations=$((violations + 1))
  fi
done

for job in "${!QUICK_COVERED_BY[@]}"; do
  if ! grep -qx "$job" <<<"$JOBS_LIST"; then
    echo "  FAIL: '${job}' is mapped in the quick-mode table but is no longer a job in ${WORKFLOW}." >&2
    violations=$((violations + 1))
  fi
done

# A name on the quick list the runner registers nowhere is a gate the fast loop
# claims and never runs.
while IFS= read -r quick_gate; do
  [[ -n "$quick_gate" ]] || continue
  if ! grep -qx "$quick_gate" <<<"$LOCAL_GATES"; then
    echo "  FAIL: QUICK_GATES in ${RUNNER} lists '${quick_gate}', which the runner registers as no gate." >&2
    violations=$((violations + 1))
  fi
done <<<"$QUICK_LIST"

# =============================================================================
# The runner's own list of gates that stand for a push-gate job.
#
# run_all_tests.sh keeps PUSH_GATE_EQUIVALENTS, and uses it to decide whether a
# run may call itself green: a gate on that list which skipped, or which this
# mode never scheduled, makes the run exit non-zero instead of reporting a clean
# tree. That list is a second copy of the mapping above, and nothing held the two
# together. The failure is silent and one-directional: add a workflow job, map it
# here, give it a conditional local gate, forget the runner's list, and a run in
# a mode that never schedules that gate still prints GREEN while the push gate
# runs it for real.
#
# The expected list is derived rather than declared. A mapping naming a gate the
# runner itself registers stands for itself; one naming a gate only the clean
# room registers is reached through the runner's clean-room gate, which is the
# gate that would have to skip for it to go unrun.
# =============================================================================

RUNNER_GATES="$(grep -oE "$RUNNER_GATE_RE" "$RUNNER" | awk '{print $2}')"

# Gates on the runner's list that stand for a STEP of a workflow job rather than
# a job of its own. The job table cannot reach these: a job's second `run:` line
# has no job id to be keyed by.
declare -A STEP_EQUIVALENTS=()

PUSH_GATE_LINE="$(grep -E '^PUSH_GATE_EQUIVALENTS=' "$RUNNER" || true)"
if [[ -z "$PUSH_GATE_LINE" ]]; then
  echo "  FAIL: ${RUNNER} declares no PUSH_GATE_EQUIVALENTS, which is the list it uses to" >&2
  echo "        refuse to report green when a gate standing for a push-gate job did not run." >&2
  violations=$((violations + 1))
  RUNNER_EQUIVALENTS=""
else
  RUNNER_EQUIVALENTS="$(sed -E 's/^PUSH_GATE_EQUIVALENTS="([^"]*)".*/\1/' <<<"$PUSH_GATE_LINE" | tr ' ' '\n' | grep -v '^$' | sort -u)"
fi

EXPECTED_EQUIVALENTS=""
for job in "${JOBS[@]}"; do
  mapping="${COVERED_BY[$job]:-}"
  [[ -z "$mapping" || "$mapping" == EXCLUDED:* ]] && continue
  if grep -qx "$mapping" <<<"$RUNNER_GATES"; then
    EXPECTED_EQUIVALENTS+="${mapping}"$'\n'
  else
    EXPECTED_EQUIVALENTS+="clean-room"$'\n'
  fi
done
for step_gate in "${!STEP_EQUIVALENTS[@]}"; do
  EXPECTED_EQUIVALENTS+="${step_gate}"$'\n'
done
EXPECTED_EQUIVALENTS="$(grep -v '^$' <<<"$EXPECTED_EQUIVALENTS" | sort -u)"

while IFS= read -r expected; do
  [[ -n "$expected" ]] || continue
  if ! grep -qx "$expected" <<<"$RUNNER_EQUIVALENTS"; then
    echo "  FAIL: gate '${expected}' stands for a push-gate job but is absent from" >&2
    echo "        PUSH_GATE_EQUIVALENTS in ${RUNNER}, so a run that never scheduled it," >&2
    echo "        or one where it skipped, would still report green." >&2
    violations=$((violations + 1))
  fi
done <<<"$EXPECTED_EQUIVALENTS"

while IFS= read -r listed; do
  [[ -n "$listed" ]] || continue
  if ! grep -qx "$listed" <<<"$EXPECTED_EQUIVALENTS"; then
    echo "  FAIL: PUSH_GATE_EQUIVALENTS in ${RUNNER} lists '${listed}', which stands for no" >&2
    echo "        workflow job and is not recorded as standing for a job's step. A run would" >&2
    echo "        be held to a gate the push gate does not run." >&2
    violations=$((violations + 1))
  fi
done <<<"$RUNNER_EQUIVALENTS"

# =============================================================================
# What the runner leaves to the clean room in the bare run.
#
# In the bare run the runner does not run the gates on ROOM_CARRIES_UNDER_FULL in
# the checkout, because the clean room runs them. A label on that list the room
# does not register is a gate a full run executes nowhere at all, and it would
# still show up green: the runner no longer runs it and nothing reports its
# absence until the push. The unit and integration tiers are registered by the
# room's quick path; in the bare run it runs them as the coverage gate, which the
# job table above already holds to the room.
# =============================================================================

CARRIES_LINE="$(grep -E '^ROOM_CARRIES_UNDER_FULL=' "$RUNNER" || true)"
if [[ -z "$CARRIES_LINE" ]]; then
  echo "  FAIL: ${RUNNER} declares no ROOM_CARRIES_UNDER_FULL, so which gates a full run leaves" >&2
  echo "        to the clean room cannot be checked." >&2
  violations=$((violations + 1))
else
  for carried in $(sed -E 's/^ROOM_CARRIES_UNDER_FULL="([^"]*)".*/\1/' <<<"$CARRIES_LINE"); do
    if ! grep -qx "$carried" <<<"$ROOM_GATES"; then
      echo "  FAIL: run_all_tests.sh leaves '${carried}' to the clean room in the bare run, but the" >&2
      echo "        clean room registers no such gate, so a full run executes it nowhere." >&2
      violations=$((violations + 1))
    fi
  done
fi

# =============================================================================
# The other direction: every gate a local run registers stands for a workflow
# job, a step of one, or a recorded reason it has none.
#
# Everything above starts from the workflow, so a gate that only the local run
# carries passed unnoticed: a production-strength hash pass ran in every bare run
# while no push ever ran it, and nothing said so. A test the local run carries
# and continuous integration does not is a test the committed code is held to
# only on a workstation, so a gate here is either carried by a job or named, with
# its reason, as one that stays local.
# =============================================================================

# Gates carried by a workflow job under another name, keyed to that job.
declare -A CARRIED_BY_JOB=(
  [unit]="coverage"
  [integration]="coverage"
  [hook-fixtures]="harness"
  [audit]="dependency-audit"
  [a11y]="e2e"
)

# Gates that stay local, each with the reason no job carries it.
declare -A LOCAL_ONLY=(
  [harness-local]="reads the gitignored per-developer settings file, which no runner has"
  [upstream-pins]="report-only and read from Alpine's live index; CI reports the same withdrawal as a warning when its installers fall back to the version Alpine serves"
  [pentest]="the operator-invoked heavyweight pentest harness: by design it runs on a workstation, in the bare run, and never in continuous integration"
  [persona-crawl]="needs the authoritative member load, private data no runner holds"
  [realdata-invariants]="needs the authoritative member load, private data no runner holds"
  [legacy-mirror]="covers code retired at go-live, and runs only when asked for by name"
  [generated-content]="pre-go-live data-load Python, which developers run locally and which retires at go-live; kept out of continuous integration to keep it fast (./run_all_tests.sh --skip-py leaves it out too)"
  [db-load-smoke]="pre-go-live data-load Python, which developers run locally and which retires at go-live; kept out of continuous integration to keep it fast (./run_all_tests.sh --skip-py leaves it out too)"
  [freestyle-db-integrity]="pre-go-live data-load Python, which developers run locally and which retires at go-live; kept out of continuous integration to keep it fast (./run_all_tests.sh --skip-py leaves it out too)"
  [legacy-pytest]="pre-go-live data-load Python, which developers run locally and which retires at go-live; kept out of continuous integration to keep it fast (./run_all_tests.sh --skip-py leaves it out too)"
  [clean-room]="an aggregate: each gate it runs is held to its own job above"
  [staging-aws-smoke]="reads the deployed staging environment, which continuous integration has no identity to reach"
  [staging-realdata-invariants]="reads the deployed staging environment, which continuous integration has no identity to reach"
  [staging-route-smoke]="reads the deployed staging environment, which continuous integration has no identity to reach"
  [staging-browser]="reads the deployed staging environment, which continuous integration has no identity to reach"
)

JOB_GATES="$(for job in "${!COVERED_BY[@]}"; do [[ "${COVERED_BY[$job]}" == EXCLUDED:* ]] || echo "${COVERED_BY[$job]}"; done)"

while IFS= read -r local_gate; do
  [[ -n "$local_gate" ]] || continue
  grep -qx "$local_gate" <<<"$JOB_GATES" && continue
  if [[ -n "${CARRIED_BY_JOB[$local_gate]:-}" ]]; then
    if ! grep -qx "${CARRIED_BY_JOB[$local_gate]}" <<<"$JOBS_LIST"; then
      echo "  FAIL: gate '${local_gate}' is recorded as carried by workflow job '${CARRIED_BY_JOB[$local_gate]}', which ${WORKFLOW} no longer has." >&2
      violations=$((violations + 1))
    fi
    continue
  fi
  [[ -n "${LOCAL_ONLY[$local_gate]:-}" ]] && continue
  echo "  FAIL: the local run registers gate '${local_gate}', which no workflow job carries and which is not" >&2
  echo "        recorded as staying local. A push would never run it. Add a job, or record why it stays local." >&2
  violations=$((violations + 1))
done <<<"$(sort -u <<<"$LOCAL_GATES")"

for local_gate in "${!LOCAL_ONLY[@]}" "${!CARRIED_BY_JOB[@]}"; do
  if ! grep -qx "$local_gate" <<<"$LOCAL_GATES"; then
    echo "  FAIL: '${local_gate}' is recorded here but no local run registers it any more." >&2
    violations=$((violations + 1))
  fi
done

# =============================================================================
# Step-level parity: every command the workflow invokes, not merely every job.
#
# Everything above is keyed by job id, and a job may run several steps. Two do:
# the convention gate runs the generated-content check after itself, and the
# harness job runs the hook fixtures after its self-check. A third step added to
# either one inherits that job's mapping and is covered by nothing, with every
# assertion above still green.
#
# So the scan reads what the workflow actually invokes — the repository scripts
# and the npm scripts — and requires each to be invoked locally too. Comments are
# stripped first, so a workflow cannot claim a step it does not run: a comment
# naming a seeding script it never calls read as an invocation until it was.
# =============================================================================

# Commands a workflow step runs that no local gate can or should reproduce.
# Adding a name here accepts that the local run cannot speak for that step.
declare -A CI_ONLY_COMMANDS=(
  # Installs the pinned sqlite3, jq and age onto the runner, which carries its
  # own versions. A workstation gets the same pins from the workstation setup
  # script, and a local run must not install tools; the installer's refusals and
  # its pinned path are driven locally by its own integration suite.
  ["scripts/ci/install-pinned-tools.sh"]="installs the runner's pinned tools"
)

WORKFLOW_CODE="$(sed -n '/^jobs:/,$p' "$WORKFLOW" | sed 's/#.*//')"
LOCAL_CODE="$(sed 's/#.*//' "$RUNNER"; sed 's/#.*//' "$CLEAN_ROOM"; printf '%s\n' "$QUICK_SCRIPT")"

INVOKED="$(grep -oE 'npm run [a-z0-9:-]+|scripts/[A-Za-z0-9_/.-]+\.(sh|py)' <<<"$WORKFLOW_CODE" | sort -u || true)"

if [[ -z "$INVOKED" ]]; then
  echo "  FAIL: parsed no invoked commands from ${WORKFLOW}; the parser and the workflow" >&2
  echo "        have diverged, and an empty scope is a broken check rather than a clean one." >&2
  violations=$((violations + 1))
fi

invoked_count=0
while IFS= read -r cmd; do
  [[ -n "$cmd" ]] || continue
  invoked_count=$((invoked_count + 1))
  if [[ -n "${CI_ONLY_COMMANDS[$cmd]:-}" ]]; then
    continue
  fi
  if ! grep -qF "$cmd" <<<"$LOCAL_CODE"; then
    echo "  FAIL: the workflow runs '${cmd}', which neither ${RUNNER}, the clean room, nor" >&2
    echo "        test:quick runs. A push would exercise it and no local run would." >&2
    echo "        Add it to a local gate, or record it as one a workstation cannot run." >&2
    violations=$((violations + 1))
  fi
done <<<"$INVOKED"

for cmd in "${!CI_ONLY_COMMANDS[@]}"; do
  if ! grep -qxF "$cmd" <<<"$INVOKED"; then
    echo "  FAIL: '${cmd}' is recorded as a workflow-only command but the workflow no longer" >&2
    echo "        invokes it." >&2
    violations=$((violations + 1))
  fi
done

if (( violations > 0 )); then
  echo "[ci-parity] FAIL (${violations})" >&2
  exit 1
fi
echo "[ci-parity] pass (${#JOBS[@]} workflow jobs and ${invoked_count} invoked commands, each with a local gate or a recorded reason)"
