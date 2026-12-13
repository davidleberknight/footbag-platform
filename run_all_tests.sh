#!/usr/bin/env bash
# run_all_tests.sh — canonical local test runner.
#
# Two local modes, --staging, and the add-on and skip flags listed under Usage:
#
#   ./run_all_tests.sh              The thorough local gate, run before a push and
#       before a staging deploy: every CI gate that is safe on a workstation (the
#       type-checks, lint, convention gate, harness self-check,
#       generated-content check, secret scan, e2e, terraform validation, the
#       security probes against a throwaway local stack, the clean room, which
#       runs the coverage thresholds, the legacy-data pytest suite and the loader
#       gates against what the push would carry), plus the pentest harness and,
#       where this machine holds the authoritative member load, the real-claim
#       crawl and the real-data invariants against it. It contacts no deployed environment of any kind, and needs no AWS
#       identity. The report-only checks, the dependency audit (--audit) and the
#       ZAP scan (--zap), run before a production deploy.
#   --quick  The fast pre-commit loop, and exactly what `npm run test:quick`
#       runs: build and test type-check, lint, conventions, harness,
#       generated-content, secret scan, and the unit and integration tiers.
#   --staging  Adds four read-only checks against staging to either mode, and
#       needs at minimum the dev-tester role, which the footbag-operator IAM user
#       also holds, so either runs it: the staging AWS adapter smoke, the
#       real-data invariants on the staging host, the route smoke against the
#       staging site (GETs only) and the anonymous browser check. It never
#       targets production and never writes to staging, and its result has no
#       bearing on a production deploy.
#
# Prints a per-gate summary with each gate's elapsed seconds, then ends every run,
# however it ends, with one verdict banner as the last output, carrying the exit
# code it returns: 0 every scheduled gate passed; 1 a gate failed, or the run was
# refused for a missing tool; 2 the command line was refused before any gate;
# 3 INCOMPLETE, a gate that stands for a push-gate job did not run; 4 VOID, the
# tree changed while the run was in flight; 5 FATAL, a real-data tree changed
# during the run; 129, 130 or 143 interrupted. In the bare run the set of gates
# matches CI, save for the two GitHub-hosted jobs listed below that cannot run
# here, and the report-only dependency audit, which reads the package registry at
# the moment it runs and so runs on request (--audit) before a production deploy.
# It also runs gates CI never does, each recorded with its reason in
# scripts/ci/check_ci_parity.sh: the pentest harness, the pre-go-live data-load
# Python (what --skip-py leaves out), the two real-data rows and the
# machine-local harness check.
#
# SAFE BY DESIGN — never touches real data:
#   - It NEVER invokes the loader-pipeline scripts (scripts/reset-local-db.sh,
#     scripts/ci/stage_*.sh) that write into legacy_data/ IN THIS CHECKOUT. The
#     clean-room gate runs the loader inside a throwaway git worktree holding
#     the committed tree plus uncommitted and untracked non-ignored files, where
#     the gitignored real-data trees a maintainer cannot regenerate are simply
#     absent. The safety rule is about what the loader can
#     overwrite, and in that worktree the answer is nothing.
#   - As defense-in-depth it fingerprints legacy_data/, curated/,
#     freestyle/inputs/ and both Terraform values files before and
#     after the run and ABORTS non-zero if any changed, so a future gate that
#     writes real data fails the run instead of clobbering.
#   The test suites themselves write only to os.tmpdir() / mktemp.
#
# SAFE BY DESIGN — reaches beyond this machine only where it says it does:
#   - Only --staging reaches a deployed environment, and only staging: its
#     preflight asks AWS who the caller is and reads staging's address and
#     dataset counts, and its four rows read staging and write nothing there.
#     Every other gate runs through aws_isolated_run
#     (scripts/lib/aws-isolation.sh), which points every credential source at
#     nothing, so a gate that starts reaching AWS fails at once rather than
#     passing wherever a key happens to work. This was trusted rather than
#     enforced until the terraform gate spent months calling STS on every run,
#     green while the operator's key worked and blaming terraform once it
#     stopped. The convention gate holds the staging contact to the staging
#     preflight and the gate_staging_* gates, and refuses any production target.
#
# Two CI jobs have no local counterpart here, and never can:
#   - CodeQL static analysis: GitHub-hosted, and its findings are triaged in the
#     repository's code-scanning view rather than at a terminal.
#   - dependency-review: a GitHub Action over a pull request's dependency diff,
#     with no standalone form; the audit gate here covers the whole tree.
#
# That list is no longer prose anyone has to keep true by hand:
# scripts/ci/check_ci_parity.sh fails the convention gate when the workflow gains
# a job, or a step invoking a command, that has neither a local gate nor a
# recorded reason it cannot have one. The list above drifted before that check
# existed, naming three jobs when there were four. The same check binds
# PUSH_GATE_EQUIVALENTS and QUICK_GATES below to that mapping, so they cannot
# drift apart.
#
# Usage:
#   ./run_all_tests.sh                    # the thorough local gate
#   ./run_all_tests.sh --quick            # the fast pre-commit loop (npm run test:quick)
#   ./run_all_tests.sh --staging          # the bare run plus the read-only staging
#                                         # checks, as footbag-operator; a dev-tester
#                                         # runs it through scripts/as-dev-tester.sh
#                                         # --account <you>
#   ./run_all_tests.sh --plan             # print what a mode would run, and exit
#   ./run_all_tests.sh --help

set -euo pipefail
cd "$(dirname "$0")"

# Credential isolation for the gates that must not reach AWS. Sourced here rather
# than inside a gate so every gate can reach it, and so the conventions gate has
# one place to assert against.
source scripts/lib/aws-isolation.sh

QUICK=0
STAGING=0
PLAN=0
PENTEST=0
ZAP=0
AUDIT=0
WITH_PERSONA_CRAWL=0
WITH_REALDATA_INVARIANTS=0
# The legacy-mirror suite covers code that is retired at go-live and takes long
# enough to matter, and the push gate never runs it, so no other flag implies it.
WITH_LEGACY_MIRROR=0
# Leaves the secret scan out of a --quick run. The push gate still runs it, so a
# run that used this ends INCOMPLETE rather than passing and says why.
SKIP_SECRET_SCAN=0
# Leaves every Python gate out of the bare run, the clean room's included. The
# push gate does not run them either, so nothing else checks them, and the run
# ends INCOMPLETE.
SKIP_PY=0
A11Y=0
FAIL_FAST=0
for arg in "$@"; do
  case "$arg" in
    --quick)              QUICK=1 ;;
    --full)
      echo "ERROR: --full is retired. The bare ./run_all_tests.sh is the thorough local gate; run it with no mode." >&2
      exit 2 ;;
    --staging)            STAGING=1 ;;
    --plan)               PLAN=1 ;;
    --with-persona-crawl) WITH_PERSONA_CRAWL=1 ;;
    --with-realdata-invariants) WITH_REALDATA_INVARIANTS=1 ;;
    --with-legacy-mirror) WITH_LEGACY_MIRROR=1 ;;
    --skip-secret-scan)   SKIP_SECRET_SCAN=1 ;;
    --skip-py)            SKIP_PY=1 ;;
    --a11y)              A11Y=1 ;;
    --pentest)            PENTEST=1 ;;
    --zap)                ZAP=1; PENTEST=1 ;;
    --audit)              AUDIT=1 ;;
    --fail-fast)          FAIL_FAST=1 ;;
    -h|--help)
      cat <<'USAGE'
Usage: ./run_all_tests.sh [--quick] [--staging] [--plan] [--fail-fast]
                          [--with-persona-crawl] [--with-realdata-invariants]
                          [--with-legacy-mirror] [--a11y] [--pentest] [--zap] [--audit]
                          [--skip-secret-scan] [--skip-py]

Canonical local test runner. Runs the CI gates that are safe on a workstation
and summarizes the results, with each gate's elapsed seconds.

Modes:
  (no mode)     The thorough local gate, before a push and before a staging
                deploy. Every CI gate that is safe on a workstation: build and
                test type-check, lint, conventions, the harness self-check, generated-content, the
                secret scan, e2e (it takes ports 3000 and 4001), terraform
                validation, the blocking security probes against a throwaway
                local stack, and the clean room, which rebuilds the tree in a
                throwaway worktree and runs the suite as the push gate sees it
                (the coverage thresholds, the loader gates and the legacy
                Python suite included). Plus the pentest harness, the a11y scan
                (carried by e2e), and the real-claim crawl and real-data
                invariants against the local database when it holds the
                authoritative member load; without that load those two rows
                report "not required" and do not hold the run back.
                Contacts no deployed environment and needs no AWS identity.
                Before any gate it checks the tools it needs and refuses, naming
                what is missing. Each test runs once: build, lint, conventions,
                generated-content and the unit and integration tiers run in the
                clean room.
  --quick       The fast pre-commit loop, and exactly what npm run test:quick
                runs: build and test type-check, lint, conventions, harness,
                generated-content, the secret scan (passing when no scanner is
                installed), and the unit and integration tiers. Ends with success
                when all of that passed, naming what only the bare run runs.

Switches:
  --staging     Adds four read-only rows against staging to either mode. They
                need at minimum the dev-tester role, which the IAM user
                footbag-operator also holds: an operator runs them directly,
                and a dev-tester through scripts/as-dev-tester.sh:
                  staging-aws-smoke            the staging AWS adapter smoke
                  staging-realdata-invariants  the whole-population invariants on
                                               the staging host (counts and
                                               PASS/FAIL only)
                  staging-route-smoke          GETs against the staging site
                  staging-browser              the anonymous browser check
                They run first, right after a preflight that finds any missing
                role, wiring or site at minute 0; a row whose needs are missing
                FAILs without running and names the fix, and the local gates
                still run. Never production, and nothing written to staging. A
                staging failure fails the run, and the verdict banner still says
                what the local rows concluded; no staging result bears on a
                production deploy.
  --plan        Print each row this run would schedule and where it points, then
                exit before anything else happens.
  --fail-fast   Stop at the first failing gate instead of running them all.

Additions to --quick (each is already part of the bare run):
  --with-persona-crawl
                The real-claim crawl: builds a claimed account for a real
                migrated record through /dev/build-claim and crawls its surfaces,
                against a dev stack the gate boots on this machine (stopping
                anything on ports 3000 and 4001) over the database it serves,
                FOOTBAG_DB_PATH or database/footbag.db. PERSONA_CRAWL_BASE_URL may
                name another loopback address; anything else is refused.
                PERSONA_CRAWL_LEGACY_ID targets a record. Needs the authoritative
                member load; without it the row reports "not required".
  --with-realdata-invariants
                Read-only, PII-safe whole-population invariants over the local
                authoritative load: reconciliation and field gates plus
                referential integrity. Output is counts and PASS/FAIL only.
                Without the load the row reports "not required"; --staging runs
                the same checks against staging's copy.
  --a11y        The axe WCAG 2.1 AA scan of the high-traffic public pages, on
                its own throwaway browser stack (in the bare run, e2e carries it).
  --pentest     The heavyweight pentest harness (npm run test:pentest:heavy):
                boots a throwaway stack and runs its blocking probes. It leaves
                out the ZAP scan unless --zap is also given.
  --zap         The OWASP ZAP scan of the local stack, added to the pentest
                harness (implies --pentest). Report-only, long and Docker-based,
                so no mode implies it: run it before a production deploy.
  --audit       The dependency audit (npm run audit). Report-only: an advisory
                warns and never fails the run, and CI reports it on every push,
                so no mode implies it: run it before a production deploy.
  --skip-secret-scan
                Leave the secret scan out of a --quick run. The push gate still
                runs it, so the run ends INCOMPLETE and names it.

Subtractions from the bare run:
  --skip-py     Leave out every gate that runs the legacy-data and freestyle
                pipelines' Python, all of it pre-go-live migration tooling, in
                the checkout and in the clean room: the Python-driven integration
                suite, the generated-content guard, the loader gate, the
                freestyle database guards and the legacy-data pytest suite. No
                Python environment is built. The push gate does not run them
                either, so nothing else checks them: the run ends INCOMPLETE and
                names them NOT RUN. Cannot be combined with --quick or
                --with-legacy-mirror.

Run only by name, in any mode:
  --with-legacy-mirror
                The legacy-mirror Python suite (legacy_data/legacy_mirror/tests/).
                Its code is retired at go-live and the push gate never runs it.

SAFE BY DESIGN: this runner never writes to legacy_data/ or curated/. The loader
gate runs only inside the clean room's throwaway worktree, which holds what the
next push would carry and nothing a maintainer cannot regenerate, and this
runner fingerprints the real-data trees before/after to prove nothing changed.

Not run here:
  - CodeQL static analysis and the pull-request dependency review: GitHub-hosted,
    with no local form.
  - Anything against production. The browser check after a production deploy is
    the operator's: npm run test:deployed -- --target production.
USAGE
      exit 0
      ;;
    *) echo "unknown arg: $arg" >&2; exit 2 ;;
  esac
done

# The bare command is the thorough local gate, and the fast loop is the one a
# reader has to ask for. --staging adds to either mode and implies neither.
if (( QUICK == 0 && SKIP_SECRET_SCAN == 1 )); then
  echo "ERROR: --skip-secret-scan is a --quick switch: the bare run is the whole gate." >&2
  exit 2
fi
if (( SKIP_PY == 1 && (QUICK == 1 || WITH_LEGACY_MIRROR == 1) )); then
  echo "ERROR: --skip-py is a switch of the bare run, and cannot be combined with --quick or --with-legacy-mirror." >&2
  exit 2
fi
FULL=$(( QUICK == 0 ? 1 : 0 ))

# The bare run implies these; the staging rows are never among them.
if (( FULL == 1 )); then
  PENTEST=1
  A11Y=1
  WITH_PERSONA_CRAWL=1
  WITH_REALDATA_INVARIANTS=1
fi

# The environment each staging row is pinned to, assigned rather than read, so a
# value exported in the operator's shell can never move a staging row elsewhere.
STAGING_SMOKE_TARGET_ENV=staging
STAGING_ROUTE_SMOKE_ENV=staging
STAGING_BROWSER_TARGET=staging

mode_label() {
  printf '%s%s' "$( (( FULL == 1 )) && echo full || echo quick)" "$( (( STAGING == 1 )) && echo +staging || true)"
}

# -----------------------------------------------------------------------------
# The verdict. Every way this run ends goes through end_run, so the last block of
# output always says what the run concluded and carries the exit code it returns:
# a pass, a failure, a fail-fast stop, an interrupt, a refusal before any gate,
# a voided run and a real-data alarm alike. Defined before the preflight, which
# can refuse the run before a single gate has started.
# -----------------------------------------------------------------------------
# shellcheck source=scripts/lib/verdict-banner.sh
source scripts/lib/verdict-banner.sh

# What the local rows concluded, set before the run ends, so a staging failure
# cannot hide what the local tree proved.
LOCAL_VERDICT=""

# Set once a verdict banner has printed, so the exit backstop below prints one
# only for a run that ended any other way.
BANNER_DONE=0

# "N passed, N failed, N skipped, N not run" over the summary rows so far. The
# rows the clean room reported for the gates it ran inside it are counted apart,
# since its own row already counts it as one gate.
gate_counts() {
  local r passed=0 failed=0 skipped=0 notrun=0 noted=0 rpass=0 rfail=0 rnot=0
  for r in ${GATE_RESULTS[@]+"${GATE_RESULTS[@]}"}; do
    case "$r" in
      "PASS (clean room"*)    rpass=$((rpass + 1)) ;;
      "FAIL (clean room"*)    rfail=$((rfail + 1)) ;;
      "NOT RUN (clean room"*) rnot=$((rnot + 1)) ;;
      PASS*)      passed=$((passed + 1)) ;;
      FAIL*)      failed=$((failed + 1)) ;;
      SKIP*)      skipped=$((skipped + 1)) ;;
      "NOT RUN"*) notrun=$((notrun + 1)) ;;
      *)          noted=$((noted + 1)) ;;
    esac
  done
  printf '%s passed, %s failed, %s skipped, %s not run' "$passed" "$failed" "$skipped" "$notrun"
  (( noted > 0 )) && printf ', %s noted' "$noted"
  (( rpass + rfail + rnot > 0 )) && printf '; inside the clean room: %s passed, %s failed, %s not run' "$rpass" "$rfail" "$rnot"
  return 0
}

# The failed gates by name, a failed clean room carrying the names of the gates
# that failed inside it.
failed_names() {
  local i inner="" name out=""
  for i in ${GATE_NAMES[@]+"${!GATE_NAMES[@]}"}; do
    [[ "${GATE_RESULTS[$i]}" == "FAIL (clean room"* ]] || continue
    # The two tiers are reported with the coverage run that executed them.
    [[ "${GATE_RESULTS[$i]}" == *"in the coverage run"* ]] && continue
    inner+="${inner:+, }${GATE_NAMES[$i]}"
  done
  for name in ${FAIL_LOGS[@]+"${FAIL_LOGS[@]}"}; do
    if [[ "$name" == clean-room && -n "$inner" ]]; then name="clean-room (${inner})"; fi
    out+="${out:+ }${name}"
  done
  printf '%s' "$out"
}

# The commit under test and whether the tree carried uncommitted changes, because
# continuous integration tests the commit alone.
tree_line() {
  local head dirty n
  head="$(git rev-parse --short=12 HEAD 2>/dev/null || echo unknown)"
  dirty="${SOURCE_TREE_LIST_BEFORE-$(git status --porcelain 2>/dev/null || true)}"
  if [[ -n "$dirty" ]]; then
    n="$(printf '%s\n' "$dirty" | grep -c . || true)"
    printf 'Tree: %s plus %s uncommitted path(s); CI tests the commit only' "$head" "$n"
  else
    printf 'Tree: %s, nothing uncommitted' "$head"
  fi
}

# end_run <WORD> <exit-code> <why> [next] -- print the banner last, then exit.
end_run() {
  local word="$1" code="$2" why="$3" next="${4:-}" fails staging="not run"
  fails="$(failed_names)"
  if (( ${STAGING:-0} == 1 )); then
    if (( ${STAGING_ANY_FAIL:-0} == 1 )); then staging="FAILED"; else staging="passed"; fi
  fi
  if [[ -z "$next" ]]; then
    case "$word" in
      GREEN)         next="push; a production deploy also needs CI green on the pushed commit" ;;
      "QUICK PASS")  next="the bare ./run_all_tests.sh before a push" ;;
      INCOMPLETE)    next="run what is named above, or run on a machine that can" ;;
      FAILED)        next="fix the failures above and re-run" ;;
      *)             next="re-run" ;;
    esac
  fi
  BANNER_DONE=1
  verdict_banner "$word" "$code" \
    "Mode: $(mode_label)" \
    "$(tree_line)" \
    "Gates: $(gate_counts)" \
    "Local rows: ${LOCAL_VERDICT:-none finished}.  Staging rows: ${staging}." \
    "Failed: ${fails:-none}" \
    "Why: ${why}" \
    "Full logs: ${GATE_LOG_DIR:-none written}/" \
    "Next: ${next}"
  exit "$code"
}

# -----------------------------------------------------------------------------
# What each mode schedules. Declared before anything touches the machine, so
# --plan can print it and stop.
# -----------------------------------------------------------------------------

# A gate that could not run has not passed, and a run carrying one cannot promise
# what a reader takes "all gates passed" to mean. Saying so is the difference
# between knowing this tree is good and knowing only that nothing objected.
#
# Only a gate that stands for a push-gate job can change that promise, though.
# The operator-only and real-data gates skip on any machine without the operator
# dataset, and the push gate never runs them either, so counting those would make
# a clean verdict unreachable and teach the reader to ignore it. They are
# reported, not held against the run.
PUSH_GATE_EQUIVALENTS="build lint conventions harness secret-scan e2e terraform security-probes clean-room"

# The fast pre-commit loop, and its one home: `npm run test:quick` is
# `./run_all_tests.sh --quick`, and check_ci_parity.sh binds this list to the
# workflow jobs the fast loop claims to carry.
QUICK_GATES="build lint conventions harness generated-content secret-scan unit integration"

# The real-data rows. Without the authoritative load on this machine they are
# not required, and their skip does not hold the verdict back.
REALDATA_ROWS="persona-crawl realdata-invariants"

# The clean room's pre-go-live data-load Python gates, which --skip-py leaves out.
# Continuous integration does not run them, so when the room could not run them
# they ran nowhere, and the verdict says so.
ROOM_PYTHON_ROWS="integration-club-chain generated-content db-load-smoke freestyle-db-integrity legacy-pytest"

# Each test runs once. In the bare run the clean room runs these against exactly what
# the next push would carry, in the runner's own conditions, so the checkout does
# not run them a second time. The unit and integration tiers run there once, as
# the coverage run. Everything that needs this machine stays in the checkout.
ROOM_CARRIES_UNDER_FULL="build lint conventions generated-content unit integration"

room_carries() {
  (( FULL == 1 )) && [[ " ${ROOM_CARRIES_UNDER_FULL} " == *" $1 "* ]]
}

# in_mode <gate> — whether this mode schedules a base gate: all of them in the
# bare run, the quick set under --quick.
in_mode() {
  (( FULL == 1 )) || [[ " ${QUICK_GATES} " == *" $1 "* ]]
}

# Where a row points, for --plan. Every row not named here runs on this machine.
gate_target() {
  case "$1" in
    staging-aws-smoke)           echo "staging (the staging AWS account, test:smoke --target ${STAGING_SMOKE_TARGET_ENV})" ;;
    staging-realdata-invariants) echo "staging (the staging host's database, read-only)" ;;
    staging-route-smoke)         echo "staging (GETs against the staging site, SMOKE_ENV=${STAGING_ROUTE_SMOKE_ENV})" ;;
    staging-browser)             echo "staging (anonymous pages, test-deployed.sh --target ${STAGING_BROWSER_TARGET})" ;;
    clean-room)                  if (( SKIP_PY == 1 )); then echo "local (a throwaway worktree, its Python gates left out by --skip-py)"; else echo "local (a throwaway worktree)"; fi ;;
    *)                           if room_carries "$1"; then echo "local (clean room)"; else echo "local"; fi ;;
  esac
}

# The staging rows run first, straight after their preflight: they are quick,
# they do not depend on this tree's build, and they then test the deploy the
# preflight saw rather than whatever staging runs an hour later.
staging_sequence() {
  run_gate staging-aws-smoke           gate_staging_aws_smoke
  run_gate staging-realdata-invariants gate_staging_realdata_invariants
  run_gate staging-route-smoke         gate_staging_route_smoke
  run_gate staging-browser             gate_staging_browser
}

# =============================================================================
# THE LOCAL GATE SEQUENCE — ADD NEW SUITES HERE.
# Each line is one gate: `run_gate <label> <command...>`, or `checkout_gate` for
# one the clean room carries in the bare run. To extend coverage as new test suites
# land, add a line (or a gate_* function below for compound gates) in the right
# place. Keep every gate SAFE: it must write only to os.tmpdir()/mktemp, never
# to legacy_data/ or curated/, and reach nothing beyond this machine.
# =============================================================================
local_sequence() {
  # The build type-checks src/ only; the tests' type-check rides in the same
  # gate, as it does in the push gate's type-check job.
  if in_mode build; then
    checkout_gate build       bash -c 'npm run build && npm run typecheck:tests'
  fi
  if in_mode lint; then
    checkout_gate lint        npm run lint
  fi
  if (( AUDIT == 1 )); then
    run_gate audit       gate_audit
  fi
  # Report-only, like the audit, in the bare run (not --quick, which must not
  # wait on docker and the network): Alpine withdraws a pinned package on its
  # own schedule, so this says when moving a pin is recommended before a build
  # needs it. It always passes; a WARNING line reaches the end-of-run notices.
  if in_mode upstream-pins; then
    run_gate upstream-pins bash scripts/ci/check_upstream_pins.sh
  fi
  if in_mode conventions; then
    checkout_gate conventions bash scripts/ci/assert_conventions.sh
  fi
  # The harness self-check's one machine-local check reads the gitignored
  # per-developer settings file, which the clean room cannot see, so in the bare run
  # the checkout runs that check alone and leaves every other one to the room.
  if (( FULL == 1 )); then
    run_gate harness-local bash scripts/ci/assert_claude_harness.sh --local-settings-only
  elif in_mode harness; then
    run_gate harness     bash scripts/ci/assert_claude_harness.sh
  fi
  if in_mode generated-content; then
    checkout_gate generated-content bash scripts/ci/assert_generated_content_current.sh
  fi
  if (( SKIP_SECRET_SCAN == 1 )); then
    note_gate secret-scan "SKIP (left out by --skip-secret-scan; the push gate still runs it)"
  elif in_mode secret-scan; then
    run_gate secret-scan gate_secret_scan
  fi
  if in_mode unit; then
    checkout_gate unit        npm run test:unit
  fi
  if in_mode integration; then
    checkout_gate integration npm run test:integration
  fi
  if in_mode e2e; then
    run_gate e2e        gate_e2e
  fi
  if in_mode terraform; then
    run_gate terraform  gate_terraform
  fi

  if (( WITH_PERSONA_CRAWL == 1 )); then
    run_gate persona-crawl gate_persona_crawl
  fi

  if (( WITH_REALDATA_INVARIANTS == 1 )); then
    run_gate realdata-invariants gate_realdata_invariants
  fi


  # The e2e gate runs every Playwright spec, the @a11y ones included, so wherever
  # it ran the a11y gate would only repeat them. It runs on its own only where
  # e2e did not, which is --quick --a11y.
  if (( A11Y == 1 )); then
    if (( QUICK == 0 )); then
      note_gate a11y "COVERED (the e2e gate ran the @a11y specs)"
    else
      run_gate a11y       gate_a11y
    fi
  fi

  if (( PENTEST == 1 )); then
    run_gate pentest    gate_pentest
  fi

  # The security probes mirror their CI job and boot a second throwaway stack.
  if in_mode security-probes; then
    run_gate security-probes gate_security_probes
  fi

  if (( WITH_LEGACY_MIRROR == 1 )); then
    run_gate legacy-mirror gate_legacy_mirror
  fi

  # The loader pipeline is absent from THIS runner for the reason it always was:
  # it writes legacy_data fixtures and is safe only where there is nothing real
  # to overwrite. The clean-room gate runs it inside a throwaway worktree holding
  # what the next push would carry and none of the gitignored real-data trees,
  # which is the same condition the runner checks out into. It installs from the
  # lockfile and re-runs the suite, so it is the longest gate, and it also runs
  # the coverage thresholds and the legacy-data pytest suite as the push gate
  # runs them.
  if in_mode clean-room; then
    local room_args=()
    (( SKIP_PY == 1 )) && room_args+=(--skip-py)
    run_gate clean-room bash scripts/ci/run_clean_room.sh --results "$CLEAN_ROOM_RESULTS" ${room_args[@]+"${room_args[@]}"}
  fi
}

# --plan: every row this mode would schedule and where it points, printed before
# anything else happens — no hook install, no artifact sweep, no preflight, no
# log directory touched — so a reader, and the suite, can see what a run would do
# without running it.
if (( PLAN == 1 )); then
  run_gate()      { printf '  %-28s %s\n' "$1" "$(gate_target "$1")"; }
  checkout_gate() { run_gate "$1"; }
  note_gate()     { printf '  %-28s %s\n' "$1" "local (not a gate of its own: $2)"; }
  CLEAN_ROOM_RESULTS=""
  echo "→ run_all_tests.sh --plan (mode: $(mode_label)). Each row this run would schedule, and where it points. Nothing has run."
  if (( STAGING == 1 )); then staging_sequence; fi
  local_sequence
  exit 0
fi

# -----------------------------------------------------------------------------
# The backstop. From here on this is a run, so every way it can end prints a
# verdict. end_run covers every exit the runner chooses; this covers the rest: a
# command that fails under set -e before any gate (a hook install, the rubbish
# sweep, a temporary directory that cannot be made), and a signal before the
# gate-time interrupt handler is installed. It also removes the scratch
# directory, so it is the run's only EXIT trap.
# -----------------------------------------------------------------------------
on_unexpected_exit() {
  local rc=$?
  rm -rf "${LOG_DIR:-}"
  (( BANNER_DONE == 1 )) && return 0
  BANNER_DONE=1
  verdict_banner ABORTED "$rc" \
    "Mode: $(mode_label)" \
    "Why: the runner stopped on an unexpected error before reaching a verdict; the lines above say where" \
    "Full logs: ${GATE_LOG_DIR:-none written}/" \
    "Next: fix what the lines above name and re-run"
}
trap on_unexpected_exit EXIT
trap 'end_run INTERRUPTED 130 "the run was stopped before its first gate"' INT
trap 'end_run INTERRUPTED 143 "the run was stopped before its first gate"' TERM
trap 'end_run INTERRUPTED 129 "the run was stopped before its first gate"' HUP

# Preflight: required tooling. Match deploy_to_aws.sh's need_cmd shape.
need_cmd() {
  local cmd="$1" pkg_hint="$2"
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "ERROR: required command not found: $cmd" >&2
    echo "Recommendation: $pkg_hint" >&2
    end_run REFUSED 1 "required command not found: ${cmd}; nothing has run" "$pkg_hint"
  fi
}
need_cmd node "Run bash scripts/setup-dev-workstation.sh (installs Node at the .nvmrc version)."
need_cmd npm  "Run bash scripts/setup-dev-workstation.sh (npm ships with Node)."
# Judged against the lockfile, not by node_modules existing: a tree installed
# before a dependency was added or moved exists and is still wrong.
source scripts/lib/npm-deps.sh
if ! npm_deps_current "$PWD"; then
  echo "ERROR: node_modules/ does not hold the versions package-lock.json pins." >&2
  echo "Recommendation: run 'npm ci' first." >&2
  end_run REFUSED 1 "node_modules/ does not hold the versions package-lock.json pins; nothing has run" "run 'npm ci' first"
fi

# Activate the repository's git hooks. npm does this on install, but a checkout
# whose dependencies were installed before that existed never re-runs it, and an
# inactive commit hook is silent: commits simply go unscanned. Idempotent.
bash scripts/install-git-hooks.sh

# Every gate's full output, and the preflight's, kept after the run. Outside the
# temporary directory the exit trap removes, because the report at the end is a
# selection and the full log is the only thing that can answer why a gate failed;
# a path to a deleted file answers nothing. One run's worth: emptied at the start
# of each run, so it never grows. The clean room keeps its own logs the same way.
GATE_LOG_DIR="${TMPDIR:-/tmp}/footbag-run-all-last"
rm -rf "$GATE_LOG_DIR"
mkdir -p "$GATE_LOG_DIR"
PREFLIGHT_LOG="${GATE_LOG_DIR}/preflight.log"
# Where the clean room writes one line per gate it ran, so each gets its own row.
CLEAN_ROOM_RESULTS="${GATE_LOG_DIR}/clean-room-results.tsv"

# Every tool the gates below reach for, reported before any of them runs, so a
# missing one is named here rather than discovered as a skip an hour in. Also
# kept, so the problems it names reappear in the notices at the end.
# shellcheck source=scripts/lib/tool-report.sh
source scripts/lib/tool-report.sh
if ! tool_report node python python3 sqlite3 ffmpeg ffprobe jq age docker gitleaks terraform 2>&1 | tee "$PREFLIGHT_LOG"; then
  echo "ERROR: a tool above is missing or not at its pinned version, so no gate runs: a" >&2
  echo "       result here would not predict CI or the hosts. Fix it with" >&2
  echo "       bash scripts/setup-dev-workstation.sh, then re-run." >&2
  exit 1
fi

# The legacy pipeline's Python environment, which the integration suite and the
# pytest gate run under. Reported, never built: it lives inside legacy_data/, and
# this runner writes nothing there. The dev launcher and the workstation setup
# script build it, through the pipeline, which is its only builder.
if (( SKIP_PY == 0 )) && ! (source scripts/lib/python-env.sh && footbag_python pipeline fail) >/dev/null 2>&1; then
  {
    echo "WARNING: the legacy pipeline's Python environment is missing, so the legacy-extractor"
    echo "         integration suite fails and the pytest gate skips. Build it with:"
    echo "           bash legacy_data/run_pipeline.sh venv"
  } | tee -a "$PREFLIGHT_LOG" >&2
fi

# -----------------------------------------------------------------------------
# Where the real-data rows (the real-claim crawl and the invariants) read the real
# dataset from: this machine's own authoritative load, or nowhere. The footbag.org
# member data is not to be copied onto a workstation, so most machines answer
# "none", and on those the two rows report that they are not required rather
# than reaching for a copy elsewhere. Staging's copy is checked by --staging, and
# only there.
#
# Local qualifies on three counts, never a name: at least 200 legacy_members
# (fixtures carry a handful, the real dump thousands), at least one row the
# footbag.org export itself wrote (a mirror-only seed has none), and at least
# one claimable Hall-of-Fame record for the crawl to target. Cached in
# REALDATA_SOURCE and printed once, so the run says which dataset it proved.
# -----------------------------------------------------------------------------
REALDATA_SOURCE=""
realdata_source() {
  [[ -n "$REALDATA_SOURCE" ]] && return 0
  local db="${FOOTBAG_DB_PATH:-./database/footbag.db}"
  local members=0 authoritative=0 claimable=0
  if [[ -f "$db" ]] && command -v sqlite3 >/dev/null 2>&1; then
    members=$(sqlite3 -readonly "$db" "SELECT COUNT(*) FROM legacy_members;" 2>/dev/null || echo 0)
    authoritative=$(sqlite3 -readonly "$db" "SELECT COUNT(*) FROM legacy_members WHERE import_source='legacy_site_data';" 2>/dev/null || echo 0)
    claimable=$(sqlite3 -readonly "$db" "SELECT COUNT(*) FROM historical_persons WHERE hof_member=1 AND legacy_member_id IS NOT NULL;" 2>/dev/null || echo 0)
  fi
  members=${members//[^0-9]/}; authoritative=${authoritative//[^0-9]/}; claimable=${claimable//[^0-9]/}
  if (( ${members:-0} >= 200 && ${authoritative:-0} > 0 && ${claimable:-0} > 0 )); then
    REALDATA_SOURCE=local
    echo "→ real-data source: local (the authoritative load at ${db})"
  else
    REALDATA_SOURCE=none
    echo "→ real-data source: none (no authoritative load at ${db}); the real-data rows are not required here, and --staging checks staging's copy read-only"
  fi
}

# One RDI_<key> value out of a probe reply, digits only.
realdata_probe_value() {
  local v
  v="$(printf '%s\n' "$1" | grep -E "^$2=" | tail -1 | cut -d= -f2-)"
  printf '%s' "${v//[^0-9]/}"
}

# -----------------------------------------------------------------------------
# The bare run's preflight. The tools a gate cannot work without, checked before the
# first gate, so a missing one is named now rather than as a failure forty
# minutes in. Only a real need refuses the run: a tool whose gate already copes
# without it is not checked here (the secret scan falls back to the pinned
# container or warns, the terraform gate and the pentest's ZAP leg skip, the
# audit warns on an unreachable registry), and that gate's SKIP row is reported
# instead. It asks no deployed environment anything and needs no AWS identity.
# -----------------------------------------------------------------------------
full_preflight() {
  local problems=() tool
  for tool in sqlite3 curl; do
    command -v "$tool" >/dev/null 2>&1 || problems+=("${tool} is not installed; bash scripts/setup-dev-workstation.sh reports how to install it")
  done

  if (( ${#problems[@]} > 0 )); then
    echo "" >&2
    echo "ERROR: the bare run cannot run on this machine as it stands. Nothing has run yet." >&2
    printf '  - %s\n' "${problems[@]}" >&2
    return 1
  fi
  echo "→ preflight: the tools every local gate needs are present; real-data source: ${REALDATA_SOURCE:-not needed}."
}

# -----------------------------------------------------------------------------
# --staging preflight. What each staging row needs, found at minute 0. A row whose
# needs are missing is recorded here with the fix, and FAILs without running when
# its turn comes, so a missing role or an unreachable site is named at the start,
# never as a raw error mid-run, and the local gates still run. Every value that
# comes back from staging is a count or an address, never a name.
# -----------------------------------------------------------------------------
declare -A STAGING_BLOCKERS=()
STAGING_URL=""

# staging_block <message> <row>... — the named rows will fail without running.
staging_block() {
  local msg="$1" row
  shift
  for row in "$@"; do
    STAGING_BLOCKERS[$row]+="  - ${msg}"$'\n'
  done
  echo "  - ${msg} (blocks: $*)"
}

# staging_blocked <row> — true, having said why, when the preflight blocked it.
staging_blocked() {
  local row="$1"
  [[ -n "${STAGING_BLOCKERS[$row]:-}" ]] || return 1
  echo "ERROR: ${row} did not run: its --staging preflight found what it needs missing:" >&2
  printf '%s' "${STAGING_BLOCKERS[$row]}" >&2
  return 0
}

staging_preflight() {
  local all=(staging-aws-smoke staging-realdata-invariants staging-route-smoke staging-browser)
  # Each fix names what puts the need in place for either identity, because the
  # rows are run by both: the footbag-operator key holder in their own shell, and
  # a dev-tester through the wrapper that names them.
  local fix_wire="the staging ssh alias, its pinned host key and the staging sudo password file for the account the alias connects as must all be in place; bash scripts/setup-operator-workstation.sh --target staging names what is missing on a footbag-operator machine, and scripts/accept-dev-tester-onboarding.sh writes them on a dev-tester's"
  local arn probe members authoritative claimable site

  echo "→ --staging preflight: checking what the staging rows need ..."
  if ! command -v aws >/dev/null 2>&1; then
    staging_block "the AWS CLI is not installed; bash scripts/setup-dev-workstation.sh --aws installs it" "${all[@]}"
  else
    # A shell with no AWS identity of its own gets the footbag-operator profile,
    # as every operator script does, and whichever identity the run ends up with
    # is proved against AWS. In this shell rather than a subshell, so the profile
    # it settles reaches the rows.
    # shellcheck source=scripts/lib/aws-profile.sh
    source scripts/lib/aws-profile.sh
    if ! aws_profile_ensure; then
      staging_block "no AWS identity in this shell authenticates (the lines above say why)" "${all[@]}"
    else
      # An AWS fact, not a profile name found in a file. The rows need at minimum
      # the dev-tester role, which the footbag-operator IAM user also holds, so
      # either runs them; any other identity is refused. The staging runtime
      # identity the smoke suite probes through must also answer.
      arn="${AWS_IDENTITY_ARN:-}"
      case "$arn" in
        *":user/footbag-operator"|*":assumed-role/FootbagDevTester/"*)
          if ! aws sts get-caller-identity --profile footbag-staging-runtime >/dev/null 2>&1; then
            staging_block "the staging runtime identity (profile footbag-staging-runtime) does not answer; scripts/install-operator-key.sh writes it for the footbag-operator key holder, and scripts/accept-dev-tester-onboarding.sh for a dev-tester" staging-aws-smoke
          fi
          ;;
        *)
          staging_block "--staging runs as the IAM user footbag-operator or as a session of the FootbagDevTester role, and this shell is ${arn:-not signed in to AWS}; a dev-tester runs it through scripts/as-dev-tester.sh --account <your-name> ./run_all_tests.sh --staging" "${all[@]}"
          ;;
      esac
    fi
  fi

  [[ -d terraform/staging/.terraform ]] \
    || staging_block "terraform/staging is not initialised; the staging smoke reads its outputs (bash scripts/setup-operator-workstation.sh --target staging initialises it)" \
         staging-aws-smoke

  # Staging's address is the one the staging host records it serves, asked of
  # the host once it confirms it is staging. In a subshell so the shared
  # library's assignments stay out of the runner's own shell.
  site="$( (
    # shellcheck source=scripts/lib/host-env-remote.sh
    source scripts/lib/host-env-remote.sh
    host_address_for staging >/dev/null 2>&1 && printf '%s' "$HOST_ADDRESS"
  ) || true)"
  if [[ -z "$site" ]]; then
    staging_block "the staging site address could not be read from the staging host; ${fix_wire}" \
      staging-route-smoke staging-browser
  elif ! curl -fsS -o /dev/null --max-time 15 "${site}/health/ready" 2>/dev/null; then
    staging_block "the staging site at ${site} does not answer its readiness check; deploy staging or wait for it to come up" \
      staging-route-smoke staging-browser
  else
    STAGING_URL="$site"
  fi

  # Staging's dataset, which the invariants row reads on the host: counts only.
  # A database without the export is not blocked here: the row runs and reports
  # its legal-name and honor gates as "prerequisite not loaded". One the export
  # has reached but left too thin to judge is blocked.
  if ! probe="$(bash scripts/realdata-staging.sh probe)"; then
    staging_block "staging's database could not be reached on the staging host; ${fix_wire}" staging-realdata-invariants
  else
    members="$(realdata_probe_value "$probe" RDI_MEMBERS)"
    authoritative="$(realdata_probe_value "$probe" RDI_AUTHORITATIVE)"
    claimable="$(realdata_probe_value "$probe" RDI_CLAIMABLE)"
    if (( ${authoritative:-0} > 0 && ( ${members:-0} < 200 || ${claimable:-0} == 0 ) )); then
      staging_block "staging's database carries no authoritative real dataset (${members:-0} legacy_members, ${authoritative:-0} from the footbag.org export, ${claimable:-0} claimable Hall-of-Fame records); an operator's staging deploy with --all-data loads it" \
        staging-realdata-invariants
    fi
  fi

  if (( ${#STAGING_BLOCKERS[@]} > 0 )); then
    echo "→ --staging preflight: the rows named above will FAIL without running; the local gates still run."
  else
    echo "→ --staging preflight: identity, staging wiring, site and dataset all present."
  fi
}

# Decided once, here in the runner's own shell, because every gate runs in a
# subshell and a choice made inside one would be made again in the next.
if (( WITH_PERSONA_CRAWL == 1 || WITH_REALDATA_INVARIANTS == 1 )); then
  realdata_source
fi
if (( FULL == 1 )); then
  # Captured and then shown, not piped through tee: under pipefail a failing
  # pipeline aborts the run on its own line, before its status can be read.
  preflight_rc=0
  full_preflight > "${GATE_LOG_DIR}/full-preflight.log" 2>&1 || preflight_rc=$?
  tee -a "$PREFLIGHT_LOG" < "${GATE_LOG_DIR}/full-preflight.log"
  (( preflight_rc == 0 )) \
    || end_run REFUSED 1 "the bare run's preflight found a tool missing (named above); nothing has run" \
         "install what is named above and re-run"
fi
# In this shell rather than a pipeline, so what it records reaches the gates; its
# output is shown and kept once it finishes.
if (( STAGING == 1 )); then
  staging_preflight > "${GATE_LOG_DIR}/staging-preflight.log" 2>&1 || true
  tee -a "$PREFLIGHT_LOG" < "${GATE_LOG_DIR}/staging-preflight.log"
fi

# Start from a clean slate: sweep the previous run's transient test/build
# artifacts before this run begins. Deliberately at the START, not the end, so
# this run's Playwright retain-on-failure traces survive for post-run debugging.
# clean_up_rubbish.sh touches no real-data tree, so it runs before the
# fingerprint snapshot below.
#
# --stale-only because this sweep is automatic and a second run is something an
# operator starts deliberately: the temp databases in the sweep's path belong to
# whatever is running right now, in this terminal or another one, and deleting
# them mid-suite fails the other run somewhere far from the cause. The flag
# spares anything young enough to still be in use; a later sweep collects it.
bash scripts/clean_up_rubbish.sh --stale-only

# -----------------------------------------------------------------------------
# No-real-data guard. Fingerprint the trees that hold irreplaceable local data.
# Python bytecode caches (__pycache__, *.pyc, .pytest_cache) are regenerable build
# artifacts, not real data, so they are pruned from the fingerprint. A stray
# bytecode write from any pytest invocation, including an ad-hoc manual run, can
# then never masquerade as a real-data change, while a genuine write to a data
# file still trips the guard.
# The find segment tolerates its own non-zero exit (broken symlinks etc.) so a
# fingerprint is always produced under 'set -o pipefail'.
# The two Terraform values files are links into the private operations checkout
# and are the live settings every apply ships, so they are fingerprinted too;
# find -H reads the file a named link points at, not the link itself.
# -----------------------------------------------------------------------------
REAL_DATA_DIRS=(legacy_data curated freestyle/inputs terraform/*/terraform.tfvars)
fingerprint() {
  local dir="$1"
  if [[ -e "$dir" ]]; then
    { find -H "$dir" \( -name '__pycache__' -o -name '.pytest_cache' \) -prune -o -name '*.pyc' -prune -o -printf '%T@ %s %p\n' 2>/dev/null || true; } | LC_ALL=C sort | sha256sum | awk '{print $1}'
  else
    echo "absent"
  fi
}
declare -A FP_BEFORE=()
for d in "${REAL_DATA_DIRS[@]}"; do FP_BEFORE["$d"]=$(fingerprint "$d"); done

# -----------------------------------------------------------------------------
# One-tree guard. A verdict is about a tree, and this run has to be about one.
#
# The gates here read the live checkout; the clean-room gate snapshots it when
# its own turn starts, an hour in. So a tree edited while the run is in flight
# is not one subject with several opinions, it is several subjects, and the
# summary presents the last one as though it spoke for all of them. That is not
# hypothetical: one run reported on at least three trees, and the convention
# gate it declared failed passed cleanly against the tree the reader was looking
# at by the time they read it. An hour was spent on the difference.
#
# Asked of git rather than of the filesystem, and by content rather than by
# modification time: what is compared is the commit this tree would produce.
# Saving a file without changing it is not a different subject. Build output and
# anything else ignored is excluded for the same reason, so a gate writing into
# dist/ or a coverage directory cannot void its own run.
# -----------------------------------------------------------------------------
# shellcheck source=scripts/lib/source-tree-state.sh
source scripts/lib/source-tree-state.sh
SOURCE_TREE_BEFORE="$(source_tree_state)"
SOURCE_TREE_LIST_BEFORE="$(git status --porcelain 2>/dev/null || true)"

# The content hash of every file that differs from the commit, tracked or not, so
# the VOID report can name a file that was already modified when the run started
# and changed again: its status line reads the same before and after.
changed_file_hashes() {
  { git diff --name-only -z HEAD 2>/dev/null; git ls-files --others --exclude-standard -z 2>/dev/null; } \
    | xargs -0 -r sha256sum 2>/dev/null | sort -k2 || true
}
SOURCE_TREE_FILES_BEFORE="$(changed_file_hashes)"

assert_source_tree_unchanged() {
  local now
  now="$(source_tree_state)"
  [[ "$now" == "$SOURCE_TREE_BEFORE" ]] && return 0

  echo "" >&2
  echo "==============================================" >&2
  echo " VERDICT VOID: the tree changed while this run was in flight" >&2
  echo "==============================================" >&2
  echo "  Not every gate above read the same source, so together they describe" >&2
  echo "  no single commit and cannot tell you whether a push will pass. The" >&2
  echo "  individual results are still true of whatever each gate happened to" >&2
  echo "  read; the verdict over them is not." >&2
  echo "" >&2
  echo "  What differs, start of run against now:" >&2
  local changed
  changed="$(diff <(printf '%s\n' "$SOURCE_TREE_FILES_BEFORE") <(changed_file_hashes) \
    | sed -nE 's/^[<>] [0-9a-f]{64}  //p' | sort -u || true)"
  if [[ -n "$changed" ]]; then
    sed 's/^/    /' <<< "$changed" >&2
  else
    echo "    no file's content differs; the commit itself moved" >&2
  fi
  echo "" >&2
  echo "  A file whose content came back to where it started is not reported" >&2
  echo "  here and does not void the run. Re-run with the tree held still." >&2
  return 1
}

assert_real_data_untouched() {
  local changed=0 d now
  for d in "${REAL_DATA_DIRS[@]}"; do
    now=$(fingerprint "$d")
    if [[ "$now" != "${FP_BEFORE[$d]}" ]]; then
      echo "FATAL: '$d/' (real-data tree) changed during this run." >&2
      changed=1
    fi
  done
  if (( changed == 1 )); then
    # Deliberately does not claim a gate did it. The fingerprint sees any writer,
    # and the tree has other legitimate ones: a legacy mirror crawl rewrites
    # mirror files for hours at a time, and a run overlapping one will trip this
    # every time while every gate behaved. Naming a cause the check cannot
    # actually observe sends the reader hunting a test bug that may not exist,
    # and a guard that cries wolf is a guard people learn to skip.
    echo "FATAL: run_all_tests.sh detected a write into a real-data tree. Investigate before trusting this run." >&2
    echo "  A gate may have written, which would be a serious bug. Check first whether another" >&2
    echo "  process was writing concurrently (a mirror crawl, a pipeline run, an editor):" >&2
    echo "    ps -eo pid,etimes,cmd | grep -i mirror" >&2
    echo "  and whether any tracked file actually changed:" >&2
    echo "    git status --short legacy_data/ curated/" >&2
    return 1
  fi
  return 0
}

# -----------------------------------------------------------------------------
# Gate runner + result tracking.
# -----------------------------------------------------------------------------
GATE_NAMES=()
GATE_RESULTS=()
FAIL_LOGS=()
ANY_FAIL=0
# Kept apart because the verdict reports them apart: a staging failure fails the
# run without taking back what the local rows proved. Either fails the run.
LOCAL_ANY_FAIL=0
STAGING_ANY_FAIL=0

# Scratch space a gate needs only while it runs (Terraform data directories, the
# persona stack's log, pytest's bytecode). In the OS tmpdir, never a real-data
# tree, and removed on exit by the backstop trap. Gate output is not kept here:
# it goes to GATE_LOG_DIR, which outlives the run.
LOG_DIR=$(mktemp -d "${TMPDIR:-/tmp}/footbag-run-all.XXXXXX")

# The gate a Ctrl-C or a kill lands in, named in the report the interrupt prints.
CURRENT_GATE=""

summarize() {
  echo ""
  echo "=============================================="
  echo " run_all_tests.sh — summary"
  echo "=============================================="
  local i
  for i in "${!GATE_NAMES[@]}"; do
    printf '  %-28s %s\n' "${GATE_NAMES[$i]}" "${GATE_RESULTS[$i]}"
  done
  echo "=============================================="
  if (( ${#FAIL_LOGS[@]} > 0 )); then
    echo " FAILED gates (${#FAIL_LOGS[@]}): ${FAIL_LOGS[*]}"
    echo "=============================================="
  fi
  echo " Every gate's full output: ${GATE_LOG_DIR}/"
  echo "=============================================="
}

# What a failed gate's log is reduced to at the end of the run: the lines that
# say something failed, wherever in the log they appeared, then the tail for
# context. A blind tail was the wrong selection. A coverage run prints its table
# after the failing assertions and pytest prints long tracebacks before its
# summary, so the last sixty lines were the table or the middle of a traceback and
# the error itself was above them. The same grammar the clean room uses, from
# scripts/lib/verdict-banner.sh, so the two reports select alike.
FAILURE_GRAMMAR="$FOOTBAG_FAILURE_GRAMMAR"

recap_gate_log() {
  local log="$1" hits total
  # `|| true` because grep finds nothing in a clean log, and under pipefail head
  # closing the pipe early can end grep on SIGPIPE; either would stop the run here.
  hits="$(grep -nE "$FAILURE_GRAMMAR" "$log" | head -n 40 || true)"
  if [[ -n "$hits" ]]; then
    total="$(grep -cE "$FAILURE_GRAMMAR" "$log" || true)"
    echo "  lines naming a failure (${total:-0} in the log, first 40, numbered into it):"
    printf '%s\n' "$hits" | sed 's/^/    /'
    echo ""
  fi
  echo "  last 20 lines:"
  tail -n 20 "$log" | sed 's/^/    /'
}

# Re-show every failed gate at the end of the run, where the reader is, rather
# than thousands of lines up where it streamed past.
dump_failures() {
  (( ${#FAIL_LOGS[@]} == 0 )) && return 0
  echo ""
  echo "=============================================="
  echo " failure details (${#FAIL_LOGS[@]} gate(s))"
  echo "=============================================="
  local name log
  for name in "${FAIL_LOGS[@]}"; do
    log="${GATE_LOG_DIR}/${name}.log"
    echo ""
    echo "──── ${name} ────"
    if [[ "$name" == clean-room ]] && grep -q ' clean-room failure details' "$log" 2>/dev/null; then
      # The room already selected each of its failed gates' errors and tails. Its
      # log streams every gate it ran, so a generic selection over it finds the
      # earliest noise first and a tail that is mostly its verdict banner.
      sed -n '/ clean-room failure details/,/Every gate.s full output, passing or failing/p' "$log" | sed 's/^/  /'
      echo "  full output: ${log}"
    elif [[ -s "$log" ]]; then
      recap_gate_log "$log"
      echo "  full output: ${log}"
    else
      echo "  (no captured output)"
    fi
  done
  echo "=============================================="
}

# Lines worth reading that a passing or skipped gate printed and nobody saw: a
# warning, a check that did not run, a stubbed seam, a deprecation. They streamed
# past an hour before the end, so they are collected here, from the preflight and
# from every gate, whatever its result. The grammar is scripts/lib/verdict-banner.sh's,
# shared with the operator scripts' closing report.
NOTICE_GRAMMAR="$FOOTBAG_NOTICE_GRAMMAR"

notices_from() {
  local label="$1" log="$2" hits total
  [[ -s "$log" ]] || return 0
  # A check that did not run comes first, so the cap below can never hide one
  # behind warnings printed earlier in the log. A passing test's own line (✓) is
  # never a notice, however its name reads: "absent" in a test title is not
  # something absent from this run.
  hits="$( { grep -E 'NOT RUN' "$log"; grep -E "$NOTICE_GRAMMAR" "$log"; } | grep -v '✓' | awk '!seen[$0]++' | head -n 15 || true)"
  [[ -n "$hits" ]] || return 0
  total="$(grep -E "$NOTICE_GRAMMAR" "$log" | grep -v '✓' | awk '!seen[$0]++' | wc -l || true)"
  echo ""
  echo "──── ${label} ────"
  printf '%s\n' "$hits" | sed 's/^/    /'
  (( total > 15 )) && echo "    (${total} in all; the rest are in ${log})"
  return 0
}

print_notices() {
  echo ""
  echo "=============================================="
  echo " notices (warnings and checks not run, from every gate)"
  echo "=============================================="
  notices_from preflight "$PREFLIGHT_LOG"
  local name
  for name in "${GATE_NAMES[@]}"; do
    notices_from "$name" "${GATE_LOG_DIR}/${name}.log"
  done
  # The clean room ends by naming what it could not prove and which tools answer
  # there with this machine's version rather than the runner's.
  if [[ -s "${GATE_LOG_DIR}/clean-room.log" ]]; then
    local block
    block="$(sed -n '/NOT PROVEN BY THIS RUN/,/^=\{10,\}/p' "${GATE_LOG_DIR}/clean-room.log" || true)"
    if [[ -n "$block" ]]; then
      echo ""
      echo "──── clean-room: not proven by that run ────"
      printf '%s\n' "$block" | sed 's/^/  /'
    fi
  fi
  echo "=============================================="
}

# Why a gate skipped, for its summary row. The clean room names each check it
# could not run; any other gate says why on its last line.
skip_reason() {
  local log="$1" reason
  # The room's summary rows, one per gate it could not run. Matched by the row's
  # shape, because the room also says "NOT RUN" in prose earlier in its output.
  reason="$(grep -E '^[[:space:]]+[a-z0-9-]+[[:space:]]+NOT RUN \(' "$log" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+/ /g' | paste -sd ';' - || true)"
  [[ -n "$reason" ]] || reason="$(grep -v '^[[:space:]]*$' "$log" | tail -n 1 | sed -E 's/^[[:space:]]+//' || true)"
  # Never cut: a truncated list drops exactly the gates at its end.
  printf '%s' "${reason:-no reason printed}"
}

# A Ctrl-C or a kill used to end the run with no report at all, and the exit trap
# then deleted every log. The logs now outlive the run, and the report for the
# gates that finished is printed on the way out, naming the one interrupted.
# on_interrupt <exit-code> -- 130 for INT, 143 for TERM, 129 for HUP.
on_interrupt() {
  trap - INT TERM HUP
  local code="${1:-130}" stopped_in="$CURRENT_GATE"
  echo "" >&2
  echo "→ run_all_tests.sh: INTERRUPTED${stopped_in:+ during the ${stopped_in} gate}. The report below covers the gates that finished." >&2
  # The room writes each gate's line as that gate finishes, so the ones it
  # completed before the interrupt still get their rows.
  if [[ "$stopped_in" == clean-room && -n "${CLEAN_ROOM_RESULTS:-}" ]]; then
    import_clean_room_results "$CLEAN_ROOM_RESULTS"
  fi
  summarize
  print_notices
  print_not_checked
  dump_failures
  # The gate the interrupt landed in never got a row, so what it had printed is
  # shown here, beside the verdict that names it.
  if [[ -n "$stopped_in" && -s "${GATE_LOG_DIR}/${stopped_in}.log" ]]; then
    echo ""
    echo "──── ${stopped_in} (interrupted) ────"
    recap_gate_log "${GATE_LOG_DIR}/${stopped_in}.log"
    echo "  full output: ${GATE_LOG_DIR}/${stopped_in}.log"
  fi
  LOCAL_VERDICT="stopped"
  end_run INTERRUPTED "$code" "the run was stopped${stopped_in:+ during the ${stopped_in} gate}; the report covers only the gates that finished"
}
trap 'on_interrupt 130' INT
trap 'on_interrupt 143' TERM
trap 'on_interrupt 129' HUP

# run_gate NAME CMD...   — a gate may return 77 to signal SKIP. Each row carries
# the gate's elapsed seconds, so a long run says where its time went.
run_gate() {
  local name="$1"; shift
  echo ""
  echo "→ [${name}] running: $*"
  local rc=0 log="${GATE_LOG_DIR}/${name}.log" started=$SECONDS took
  CURRENT_GATE="$name"
  # tee keeps the live output while capturing it; PIPESTATUS[0] is the gate's
  # own exit code (not tee's). Toggle set -e so a failing gate does not abort
  # the whole pipeline before we record its result.
  #
  # The pipeline runs inside one subshell, so this shell, which holds the
  # interrupt trap, waits on a single foreground child. An interrupt that landed
  # while this shell was still setting up a two-process pipeline left it
  # spinning in its signal handler for good, with the trap never run and both
  # children never reaped; with one child there is no such window.
  set +e
  ( "$@" 2>&1 | tee "$log"; exit "${PIPESTATUS[0]}" )
  rc=$?
  set -e
  took=$(( SECONDS - started ))
  CURRENT_GATE=""
  GATE_NAMES+=("$name")
  if (( rc == 0 )); then
    GATE_RESULTS+=("PASS [${took}s]")
    echo "→ [${name}] PASS (${took}s)"
  elif (( rc == 77 )); then
    GATE_RESULTS+=("SKIP ($(skip_reason "$log")) [${took}s]")
    echo "→ [${name}] SKIP (${took}s)"
  else
    GATE_RESULTS+=("FAIL (exit ${rc}) [${took}s]")
    FAIL_LOGS+=("$name")
    ANY_FAIL=1
    if [[ "$name" == staging-* ]]; then STAGING_ANY_FAIL=1; else LOCAL_ANY_FAIL=1; fi
    echo "ERROR: [${name}] FAILED (exit ${rc}, ${took}s)" >&2
  fi
  # Here rather than after the call, so a fail-fast exit below still reports each
  # gate the clean room ran. The gate itself ran in a subshell and cannot do it.
  if [[ "$name" == clean-room && -n "${CLEAN_ROOM_RESULTS:-}" ]]; then
    import_clean_room_results "$CLEAN_ROOM_RESULTS"
  fi
  if (( rc != 0 && rc != 77 )); then
    if (( FAIL_FAST == 1 )); then
      # Report before the fingerprint guard, not after: it exits 2 on its own, and
      # its most common trip is an unrelated concurrent writer rather than
      # anything a gate did. Going first, it threw away the gate table and every
      # failure tail this run had already produced. See the same ordering in
      # final_verdict.
      summarize
      print_notices
      print_not_checked
      dump_failures
      LOCAL_VERDICT="stopped"
      if ! assert_real_data_untouched; then
        end_run FATAL 5 "a real-data tree changed during this run (the FATAL lines above); do not trust any result" \
          "find what wrote into the real-data tree before re-running"
      fi
      end_run FAILED 1 "--fail-fast stopped the run at its first failing gate, ${name}" "fix ${name} and re-run"
    fi
  fi
}

# A summary row for something this run did not execute as a gate of its own,
# with the reason in the row.
note_gate() {
  GATE_NAMES+=("$1")
  GATE_RESULTS+=("$2")
  echo "→ [$1] $2"
}

SKIPPED_PREDICTIVE=()
SKIPPED_LOCAL_ONLY=()
NOT_SCHEDULED_QUICK=()
NOT_SCHEDULED_OPT_IN=()

# What this run did not check, printed on every exit that reports: the normal end,
# a fail-fast stop and an interrupt. It fills SKIPPED_PREDICTIVE, which the final
# verdict reads.
#
# Printed on every run, including a clean one. The question this runner exists to
# answer is "will my push pass", and the honest answer always carries a footnote:
# a short list of things GitHub will do that no workstation can. Printing it only
# on failure would teach the reader that a clean run checked everything, which is
# the belief that makes a surprise red mark surprising.
print_not_checked() {
  local i _equivalent _opt_in names
  SKIPPED_PREDICTIVE=()
  SKIPPED_LOCAL_ONLY=()
  NOT_SCHEDULED_QUICK=()
  NOT_SCHEDULED_OPT_IN=()
  names="$(printf '%s\n' "${GATE_NAMES[@]}")"
  SKIPPED_CI_COVERED=()
  for i in "${!GATE_NAMES[@]}"; do
    [[ "${GATE_RESULTS[$i]}" == SKIP* ]] || continue
    if grep -qw "${GATE_NAMES[$i]}" <<< "$PUSH_GATE_EQUIVALENTS"; then
      # A push-gate check that skipped itself here (a tool this machine lacks) is
      # run by continuous integration on every push, and the release gate requires
      # that run green for the commit, so it is named rather than held against the
      # verdict. A check with no result at all stays below, as a real gap.
      SKIPPED_CI_COVERED+=("${GATE_NAMES[$i]}: ${GATE_RESULTS[$i]}")
    else
      SKIPPED_LOCAL_ONLY+=("${GATE_NAMES[$i]}: ${GATE_RESULTS[$i]}")
    fi
  done

  # A gate this mode never scheduled is as unchecked as one that tried and could
  # not run, and counting only the second is how a --quick run once came to
  # announce that everything the push gate runs had passed here. Under --quick
  # they are named as what it leaves out, and its verdict says the bare run runs them.
  for _equivalent in $PUSH_GATE_EQUIVALENTS; do
    grep -qx "$_equivalent" <<< "$names" && continue
    if (( FULL == 1 )) && grep -qx clean-room <<< "$names"; then
      # In the bare run every one of these is scheduled, in the checkout or in the
      # clean room, so a missing row means the room stopped before reporting it.
      SKIPPED_PREDICTIVE+=("${_equivalent} (the clean room runs it in the bare run and reported no result; see the clean-room row)")
    elif (( FULL == 1 )); then
      SKIPPED_PREDICTIVE+=("${_equivalent} (not reached: the run stopped before the clean room, which runs it in the bare run)")
    else
      NOT_SCHEDULED_QUICK+=("${_equivalent} (left out by --quick; the bare run runs it)")
    fi
  done

  # The opt-in gates this mode never scheduled, each with the switch that runs
  # it. None stands for a push-gate job, but a run that says nothing about them
  # lets the reader believe it ran everything. The a11y scan is not missing where
  # the e2e gate ran, since that gate runs every @a11y spec.
  for _opt_in in \
    "persona-crawl:--with-persona-crawl" \
    "realdata-invariants:--with-realdata-invariants" \
    "a11y:--a11y" \
    "pentest:--pentest" \
    "legacy-mirror:--with-legacy-mirror"; do
    grep -qx "${_opt_in%%:*}" <<< "$names" && continue
    if [[ "${_opt_in%%:*}" == a11y ]] && grep -qx e2e <<< "$names"; then continue; fi
    NOT_SCHEDULED_OPT_IN+=("${_opt_in%%:*} (not run; ${_opt_in#*:} runs it)")
  done
  if (( ${AUDIT:-0} == 0 )); then
    NOT_SCHEDULED_OPT_IN+=("the dependency audit (not run; --audit runs it, before a production deploy)")
  fi
  if (( ${ZAP:-0} == 0 )); then
    NOT_SCHEDULED_OPT_IN+=("the ZAP scan (not run; --zap runs it, before a production deploy)")
  fi
  if (( STAGING == 0 )); then
    NOT_SCHEDULED_OPT_IN+=("the read-only staging checks (not run; --staging runs them, as footbag-operator or a dev-tester)")
  fi

  echo ""
  echo "=============================================="
  echo " WHAT THIS RUN DID NOT CHECK"
  echo "=============================================="
  echo "  Never checkable on any workstation:"
  echo "    CodeQL static analysis   runs on GitHub's own infrastructure. It reports"
  echo "                             findings into the repository's code-scanning view"
  echo "                             rather than failing the push."
  echo "    dependency review        runs only on a pull request, and only looks at a"
  echo "                             change to the dependency list."
  if (( ${#SKIPPED_LOCAL_ONLY[@]} > 0 )); then
    echo ""
    echo "  Not run here, and not run by the push gate either, so they change nothing"
    echo "  about whether your push passes:"
    printf '    %s\n' "${SKIPPED_LOCAL_ONLY[@]}"
  fi
  echo ""
  echo "  WARNING: opt-in checks this run did not do. The push gate does not run"
  echo "  them either, so they change nothing about whether your push passes:"
  if (( ${#NOT_SCHEDULED_OPT_IN[@]} > 0 )); then
    printf '    %s\n' "${NOT_SCHEDULED_OPT_IN[@]}"
  fi
  # The pentest gate runs the scriptable probes, and the passive ZAP baseline only
  # under --zap (named above when it did not run); the harness's two heavier legs
  # run only when asked for, whatever this runner's flags.
  echo "    pentest active ZAP scan and dependency scan (not run; npm run test:pentest:heavy -- --all runs them)"
  if (( ${#NOT_SCHEDULED_QUICK[@]} > 0 )); then
    echo ""
    echo "  THE PUSH GATE ALSO RUNS THESE, WHICH --quick LEAVES OUT:"
    printf '    %s\n' "${NOT_SCHEDULED_QUICK[@]}"
  fi
  if (( ${#SKIPPED_CI_COVERED[@]} > 0 )); then
    echo ""
    echo "  CONTINUOUS INTEGRATION RUNS THESE ON EVERY PUSH; THIS MACHINE SKIPPED THEM:"
    printf '    %s\n' "${SKIPPED_CI_COVERED[@]}"
  fi
  if (( ${#SKIPPED_PREDICTIVE[@]} > 0 )); then
    echo ""
    echo "  THE PUSH GATE RUNS THESE AND THIS RUN COULD NOT:"
    printf '    %s\n' "${SKIPPED_PREDICTIVE[@]}"
  fi
  echo "=============================================="
}

# run_gate for a gate the clean room carries in the bare run: runs it in every other
# mode, and in the bare run leaves it to the room, whose own row replaces it.
checkout_gate() {
  if room_carries "$1"; then
    echo ""
    echo "→ [$1] left to the clean room, which runs it once against what the push would carry"
    return 0
  fi
  run_gate "$@"
}

# One summary row per gate the clean room ran, read from the file it writes, so
# the table says which check failed rather than only that the room did. The
# room's own row still carries the verdict and the failure recap; these rows add
# no failure of their own. The coverage run is the unit and integration tiers, so
# those two rows follow its result.
import_clean_room_results() {
  local file="$1" label status detail coverage_status="" tier
  [[ -s "$file" ]] || return 0
  while IFS=$'\t' read -r label status detail; do
    [[ -n "$label" ]] || continue
    case "$status" in
      PASS)   GATE_RESULTS+=("PASS (clean room)") ;;
      FAIL)   GATE_RESULTS+=("FAIL (clean room${detail:+, ${detail}})") ;;
      NOTRUN) GATE_RESULTS+=("NOT RUN (clean room: ${detail:-no reason given})") ;;
      *)      continue ;;
    esac
    GATE_NAMES+=("$label")
    [[ "$label" == coverage ]] && coverage_status="$status"
  done < "$file"
  [[ -n "$coverage_status" ]] || return 0
  for tier in unit integration; do
    # A here-string, not a pipe: grep -q exiting early can kill the writer on
    # SIGPIPE, and under pipefail a match then reads as a miss.
    grep -qx "$tier" <<< "$(printf '%s\n' "${GATE_NAMES[@]}")" && continue
    GATE_NAMES+=("$tier")
    case "$coverage_status" in
      PASS) GATE_RESULTS+=("PASS (clean room, in the coverage run)") ;;
      FAIL) GATE_RESULTS+=("FAIL (clean room, in the coverage run)") ;;
      *)    GATE_RESULTS+=("NOT RUN (clean room: the coverage run did not run)") ;;
    esac
  done
  return 0
}

# -----------------------------------------------------------------------------
# The verdict.
# -----------------------------------------------------------------------------

# The skipped rows that stand between this run and a clean verdict, by name. A
# skipped gate is a check that did not happen, so it holds the verdict at
# INCOMPLETE, with three exceptions: a staging row, because what staging does
# never bears on the local tree; a push-gate check, because continuous
# integration runs it on every push and a production deploy requires that run
# green for the commit; and a real-data row, which skips only where the data it
# needs is not on this machine and never holds a run back. A data-load Python
# gate the clean room reported NOT RUN counts too, since nothing else runs it.
uncovered_skips() {
  local i out=()
  for i in "${!GATE_NAMES[@]}"; do
    if [[ "${GATE_RESULTS[$i]}" == "NOT RUN (clean room"* && " ${ROOM_PYTHON_ROWS} " == *" ${GATE_NAMES[$i]} "* ]]; then
      out+=("${GATE_NAMES[$i]}")
      continue
    fi
    [[ "${GATE_RESULTS[$i]}" == SKIP* ]] || continue
    [[ "${GATE_NAMES[$i]}" == staging-* ]] && continue
    [[ " ${PUSH_GATE_EQUIVALENTS} " == *" ${GATE_NAMES[$i]} "* ]] && continue
    [[ " ${REALDATA_ROWS} " == *" ${GATE_NAMES[$i]} "* ]] && continue
    out+=("${GATE_NAMES[$i]}")
  done
  printf '%s' "${out[*]+${out[*]}}"
}

# The verdict, after the whole report, and in this order: a real-data alarm, then
# a tree that changed mid-run, then the local rows, then the staging rows. Both
# guards return rather than exit, so the banner still carries the gate counts;
# what trips the real-data guard is usually a legacy mirror crawl writing beside
# the run rather than a gate misbehaving. The local rows are judged on their own,
# so a staging failure fails the run without taking back what they proved.
final_verdict() {
  local uncovered local_why=""
  if ! assert_real_data_untouched; then
    LOCAL_VERDICT="not trusted"
    end_run FATAL 5 "a real-data tree changed during this run (the FATAL lines above); do not trust any result" \
      "find what wrote into the real-data tree before re-running"
  fi
  if ! assert_source_tree_unchanged; then
    LOCAL_VERDICT="void"
    end_run VOID 4 "the tree changed while the run was in flight, so the gates did not all read the same source" \
      "hold the tree still and re-run"
  fi

  # A tool the project uses belongs on the workstation. Its absence does not fail
  # the run, because continuous integration runs the check, but it is never quiet.
  if (( ${#SKIPPED_CI_COVERED[@]} > 0 )); then
    echo "WARNING: this machine lacks a tool the project uses, so these checks were skipped here" >&2
    echo "  (continuous integration runs them on every push):" >&2
    printf '    %s\n' "${SKIPPED_CI_COVERED[@]}" >&2
    echo "  Install what they need: bash scripts/setup-dev-workstation.sh reports how." >&2
  fi

  uncovered="$(uncovered_skips)"
  if (( LOCAL_ANY_FAIL == 1 )); then
    LOCAL_VERDICT="FAILED"
  elif (( ${#SKIPPED_PREDICTIVE[@]} > 0 )); then
    LOCAL_VERDICT="INCOMPLETE"
    local_why="the push gate runs the checks listed under THE PUSH GATE RUNS THESE AND THIS RUN COULD NOT, and this run has no result for them"
  elif (( ${SKIP_PY:-0} == 1 )); then
    # Asked for, not a missing tool: the Python gates are named NOT RUN in the
    # clean-room rows above.
    LOCAL_VERDICT="INCOMPLETE"
    local_why="--skip-py left out every Python gate (named NOT RUN above), which continuous integration does not run either"
  elif [[ -n "$uncovered" ]]; then
    LOCAL_VERDICT="INCOMPLETE"
    local_why="these gates skipped, and continuous integration does not run them: ${uncovered}"
  elif (( FULL == 1 )); then
    LOCAL_VERDICT="GREEN"
    local_why="everything the push gate runs, apart from the two GitHub-only jobs named above, ran here and passed"
  else
    LOCAL_VERDICT="QUICK PASS"
    local_why="everything --quick schedules passed; the push gate also runs the gates named above, which the bare run runs"
  fi

  if (( LOCAL_ANY_FAIL == 1 )); then
    end_run FAILED 1 "one or more local gates failed (details above)"
  fi
  if (( STAGING_ANY_FAIL == 1 )); then
    end_run FAILED 1 "the staging rows failed (details above); the local rows on their own are ${LOCAL_VERDICT}"
  fi
  case "$LOCAL_VERDICT" in
    INCOMPLETE) end_run INCOMPLETE 3 "$local_why" ;;
    *)          end_run "$LOCAL_VERDICT" 0 "$local_why" ;;
  esac
}

# -----------------------------------------------------------------------------
# Compound / conditional gate bodies.
# -----------------------------------------------------------------------------
gate_terraform() {
  if ! command -v terraform >/dev/null 2>&1; then
    echo "  terraform CLI absent — skipping (CI's terraform job covers it)."
    return 77
  fi
  # Every check runs and every failure is named. run_gate calls this with errexit
  # off, so a step's status is either collected here or lost: left alone, the
  # function's status was the last tree's, and a broken format check or a broken
  # earlier tree reported PASS while the push gate's terraform job went red.
  local failed=()
  # Format-check the files git would commit, tracked or new and not ignored,
  # because that is the set CI's clean checkout holds. A recursive check also
  # reads a workstation's gitignored terraform.tfvars and fails the local run on
  # a file the push never carries. A tracked file deleted from disk is dropped,
  # since fmt fails on a path that does not exist.
  local listed=() fmt_files=() f
  mapfile -d '' -t listed < <(git -C terraform ls-files -z --cached --others \
    --exclude-standard --deduplicate -- '*.tf' '*.tfvars' '*.tftest.hcl')
  for f in ${listed[@]+"${listed[@]}"}; do
    [[ -f "terraform/$f" ]] && fmt_files+=("$f")
  done
  if (( ${#fmt_files[@]} == 0 )); then
    echo "  terraform: git lists no .tf or .tfvars file under terraform/" >&2
    failed+=("fmt -check")
  else
    ( cd terraform && aws_isolated_run terraform fmt -check "${fmt_files[@]}" ) \
      || failed+=("fmt -check")
  fi
  local d data_dir
  local plugin_arg=()
  # Terraform's own provider cache, in the conventional place under the home
  # directory: providers are hundreds of megabytes per stack, and the data
  # directory below is thrown away after every run, so without a cache that
  # outlives it every run downloads them all again for every stack. Outside the
  # repository, so it is never tracked and never read as a change to the tree.
  local plugin_cache="${TF_PLUGIN_CACHE_DIR:-${HOME}/.terraform.d/plugin-cache}"
  mkdir -p "$plugin_cache"
  for d in staging production shared identity; do
    # `-backend=false` disables *configuring* a backend, not *using* one:
    # terraform's own help says it uses "what was previously initialized
    # instead". An operator's `terraform init` leaves a .terraform holding the S3
    # state backend, so this gate used to load it and call STS on every run —
    # green while the key worked, and blaming terraform for a dead key once it
    # stopped. A throwaway TF_DATA_DIR leaves no previous initialization to
    # reuse, which is what makes the init offline; it lands under LOG_DIR so the
    # existing EXIT trap removes it and the operator's own .terraform (which the
    # staging smoke reads outputs from) is never touched.
    #
    # -plugin-dir reuses the providers already on disk, ~740M per stack, so
    # nothing is re-downloaded. Where there is no local mirror it is omitted and
    # init resolves providers through the shared cache above, downloading only
    # what the cache does not yet hold.
    #
    # aws_isolated_run is what keeps this honest: it is enforcement, not
    # decoration. Remove it and a future edit can start reaching AWS again
    # without anything failing on a machine where a key happens to work.
    data_dir="${LOG_DIR}/terraform-${d}"
    plugin_arg=()
    [[ -d "terraform/$d/.terraform/providers" ]] && plugin_arg=(-plugin-dir=.terraform/providers)
    (
      cd "terraform/$d"
      export TF_DATA_DIR="$data_dir"
      export TF_PLUGIN_CACHE_DIR="$plugin_cache"
      aws_isolated_run terraform init -backend=false \
        ${plugin_arg[@]+"${plugin_arg[@]}"} >/dev/null \
        && aws_isolated_run terraform validate >/dev/null
    ) || failed+=("$d")
    # init and validate print nothing useful on success, so without this line
    # a passing gate's log is empty and cannot show which stacks it covered.
    [[ " ${failed[*]-} " == *" $d "* ]] || echo "terraform: ${d} initialised and validated"
  done
  if (( ${#failed[@]} )); then
    echo "ERROR: terraform failed: ${failed[*]}" >&2
    return 1
  fi
}

# Reclaim a TCP port from any leaked holder before the e2e gate. Playwright's
# webServer runs with reuseExistingServer:false, so a stray dev server on 3000
# (or image worker on 4001) makes the gate fail with "port already used". Mirror
# run_dev.sh's kill_port: TERM, brief wait, then KILL.
reclaim_port() {
  local port="$1" pids=""
  if command -v lsof >/dev/null 2>&1; then
    pids=$(lsof -ti:"${port}" 2>/dev/null || true)
  elif command -v fuser >/dev/null 2>&1; then
    pids=$(fuser "${port}/tcp" 2>/dev/null | tr -d ' ' || true)
  fi
  if [[ -n "$pids" ]]; then
    echo "  → reclaiming port ${port} from PIDs: ${pids}"
    kill -TERM ${pids} 2>/dev/null || true
    sleep 1
    kill -KILL ${pids} 2>/dev/null || true
  fi
}

gate_e2e() {
  # run_gate calls this with errexit off, so each check's status is collected
  # here; otherwise the gate's status is the rendered-style check's alone, and a
  # failing browser test reads PASS.
  local failed=()
  reclaim_port 3000
  reclaim_port 4001
  npm run test:e2e || failed+=("browser suite")
  # The rendered-style check boots its own throwaway stack on the same ports, so
  # it runs after the browser suite's stack has gone. Read-only here: run on its
  # own, the check lowers its committed baseline as findings are fixed, and a file
  # written mid-run would void this run's verdict.
  reclaim_port 3000
  reclaim_port 4001
  RENDERED_STYLE_READ_ONLY=1 npm run test:rendered-style || failed+=("rendered-style check")
  if (( ${#failed[@]} )); then
    echo "ERROR: e2e failed: ${failed[*]}" >&2
    return 1
  fi
}

gate_a11y() {
  # Boots the same throwaway e2e stack, so reclaim its ports first like the e2e
  # gate. Runs only the @a11y-tagged Playwright tests (the axe WCAG 2.1 AA scan
  # of the high-traffic public pages plus the keyboard/label checks). The stack
  # writes only to os.tmpdir(), so the no-real-data guard stays satisfied.
  reclaim_port 3000
  reclaim_port 4001
  npm run test:e2e:a11y
}

gate_pentest() {
  # Boots a throwaway stack on 3000/4001, so reclaim those ports first like the
  # e2e gate. Under --zap a ZAP scan that did not complete, Docker's absence
  # included, fails the gate once the scriptable probes have run. The harness
  # writes only to os.tmpdir(), so the no-real-data guard stays satisfied.
  reclaim_port 3000
  reclaim_port 4001
  if (( ZAP == 1 )); then
    npm run test:pentest:heavy -- --require-zap
  else
    npm run test:pentest:heavy -- --no-zap
  fi
}

gate_security_probes() {
  # The blocking security probes both deploy scripts run against a deployed
  # target (auth-gate enforcement, anti-enumeration response equivalence, the
  # dev-surface environment contract), pointed at a throwaway local stack so the
  # same contract is checked before a push rather than only after a deploy. The
  # anti-enumeration probe needs the canonical personas registered, which is why
  # the refresh call runs before the probes. The stack writes only to
  # os.tmpdir(), so the no-real-data guard stays satisfied.
  reclaim_port 3000
  reclaim_port 4001
  bash scripts/e2e/start-stack.sh &
  local stack_pid=$! rc=0 i
  for i in $(seq 1 60); do
    curl -fsS http://127.0.0.1:3000/health/ready >/dev/null 2>&1 && break
    sleep 1
  done
  if curl -fsS http://127.0.0.1:3000/health/ready >/dev/null 2>&1; then
    curl -fsS -X POST -H "Origin: http://127.0.0.1:3000" \
      http://127.0.0.1:3000/dev/personas/refresh >/dev/null || rc=$?
    if (( rc == 0 )); then
      BASE_URL=http://127.0.0.1:3000 SMOKE_ENV=development \
        bash scripts/smoke-security.sh || rc=$?
    fi
  else
    echo "  stack never became ready — failing the gate." >&2
    rc=1
  fi
  # The gate owns the stack it started: tear it down on every path, including
  # failure, so no leaked server holds the port for the next gate or the next run.
  kill -TERM "$stack_pid" 2>/dev/null || true
  wait "$stack_pid" 2>/dev/null || true
  reclaim_port 3000
  reclaim_port 4001
  return "$rc"
}

gate_persona_crawl() {
  # The real-claim crawl builds a claimed account for a real migrated record via
  # /dev/build-claim, against loaded pipeline data and the real image worker. The
  # in-suite seeded-persona crawl runs separately in the integration gate.
  #
  # Local only. The build registers, verifies and claims an account, so the base
  # URL must be loopback: an address exported in the shell would otherwise send
  # those writes to whatever it names. Refused before anything boots.
  local base="${PERSONA_CRAWL_BASE_URL:-http://localhost:3000}"
  local loopback_re='^https?://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/.*)?$'
  if [[ ! "$base" =~ $loopback_re ]]; then
    echo "ERROR: PERSONA_CRAWL_BASE_URL is ${base}, which is not a loopback address (localhost, 127.0.0.1 or [::1])." >&2
    echo "  The crawl registers and claims an account, so it only ever walks a stack on this machine." >&2
    echo "Recommendation: unset PERSONA_CRAWL_BASE_URL, or point it at a stack on this machine." >&2
    return 1
  fi

  # Without the authoritative load there is no real record to claim here, and
  # the row is not required.
  realdata_source
  if [[ "$REALDATA_SOURCE" != local ]]; then
    echo "  not required: no authoritative member load on this machine, so there is no real record to claim (the footbag.org member data is operator-held)."
    return 77
  fi

  # The booted stack serves FOOTBAG_DB_PATH when it is set, so that is the file
  # probed: a claimable real record (a Hall-of-Fame honoree with a legacy link,
  # the crawl's default target). A name-free, dataset-agnostic probe.
  local db="${FOOTBAG_DB_PATH:-database/footbag.db}"
  local have_db=0
  if [[ -f "$db" ]] && command -v sqlite3 >/dev/null 2>&1; then
    local claimable
    claimable=$(sqlite3 -readonly "$db" "SELECT COUNT(*) FROM historical_persons WHERE hof_member=1 AND legacy_member_id IS NOT NULL;" 2>/dev/null || echo 0)
    [[ "${claimable}" != "0" ]] && have_db=1
  fi
  if (( have_db == 0 )); then
    echo "ERROR: persona crawl needs a loaded dev DB at ${db} (a claimable Hall-of-Fame record)." >&2
    echo "Recommendation: build the dev DB with ./run_dev.sh --from-csv or --all-data, then re-run." >&2
    return 1
  fi

  reclaim_port 3000
  reclaim_port 4001

  # Boot the dev stack (web + image worker) against the existing loaded DB. No
  # rebuild flag → no DB work, so nothing is written under legacy_data/ or
  # curated/ and the real-data fingerprint guard stays satisfied.
  # scripts/dev.sh installs a trap that kills both children on SIGTERM, so
  # signaling this PID cascades the shutdown; reclaim_port is the backstop.
  ./run_dev.sh >"${LOG_DIR}/persona-stack.log" 2>&1 &
  local stack_pid=$!

  local ready=0 i
  for i in $(seq 1 60); do
    if curl -fsS -o /dev/null --max-time 2 "${base}/" 2>/dev/null; then ready=1; break; fi
    kill -0 "${stack_pid}" 2>/dev/null || break
    sleep 2
  done

  local rc=0
  if (( ready == 0 )); then
    # The stack's log lives under LOG_DIR, which this script's EXIT trap removes,
    # so naming the path hands the reader a file that is gone by the time they
    # read the message. Whatever the stack said about why it would not boot — a
    # port still held, a schema mismatch, a worker that died — is printed here or
    # it is lost.
    echo "ERROR: dev stack did not become ready at ${base} within the timeout." >&2
    echo "Last 60 lines of the stack's own output:" >&2
    if [[ -s "${LOG_DIR}/persona-stack.log" ]]; then
      tail -n 60 "${LOG_DIR}/persona-stack.log" >&2
    else
      echo "  (the stack produced no output at all)" >&2
    fi
    rc=1
  else
    npm run test:persona-crawl
    rc=$?
  fi

  kill -TERM "${stack_pid}" 2>/dev/null || true
  sleep 3
  kill -KILL "${stack_pid}" 2>/dev/null || true
  reclaim_port 3000
  reclaim_port 4001
  return $rc
}

gate_realdata_invariants() {
  # Read-only, PII-safe whole-population invariants over this machine's
  # authoritative load. Emits only counts and PASS/FAIL, never names or emails,
  # and runs no writer, so the real-data fingerprint guard stays satisfied.
  # Without the load the row is not required; --staging checks staging's copy.
  #
  # A 78 from the import gates means the members are entirely mirror-derived,
  # so the authoritative-only gates (real_name, honor flags) cannot pass for want
  # of data: a hard error. And an '@' anywhere in the output means a query
  # selected a contact field, so the output is withheld and the gate fails
  # rather than letting a real address reach a test log.
  local db="${FOOTBAG_DB_PATH:-./database/footbag.db}"
  local out rc=0 mirror_only=0

  realdata_source
  if [[ "$REALDATA_SOURCE" != local ]]; then
    echo "  not required: no authoritative member load on this machine (the footbag.org member data is operator-held); --staging checks staging's copy read-only."
    return 77
  fi

  # The field/reconciliation gates (G1-G6), then, unless the load is mirror-only,
  # the referential-integrity checks (RI1-RI3) from the one script that also
  # runs on the staging host.
  local g_out g_rc=0 ri_out ri_rc=0
  g_out=$(FOOTBAG_DB_PATH="${db}" bash scripts/validate-legacy-import-gates.sh 2>&1) || g_rc=$?
  out="$(printf '── reconciliation + field invariants (G1-G6) ──\n%s' "${g_out}")"
  if (( g_rc == 78 )); then
    mirror_only=1
    rc=78
  else
    ri_out=$(FOOTBAG_DB_PATH="${db}" bash scripts/validate-realdata-ri.sh 2>&1) || ri_rc=$?
    out="$(printf '%s\n── referential integrity ──\n%s' "${out}" "${ri_out}")"
    # The honours flags as loaded, and the audited results for the member data
    # in hand. Both read data only a maintainer holds, which is why they run
    # here rather than in the pytest suite, and both print counts only.
    local py h_out h_rc=0 a_out a_rc=0
    if py="$(pipeline_python)"; then
      h_out=$(PYTHONPYCACHEPREFIX="${LOG_DIR}/pytest-pycache" "$py" \
        legacy_data/member_data_scripts/validate_legacy_honors.py --flags-from-db --db "${db}" 2>&1) || h_rc=$?
      a_out=$(PYTHONPYCACHEPREFIX="${LOG_DIR}/pytest-pycache" "$py" \
        legacy_data/member_data_scripts/audit_member_data.py --db "${db}" 2>&1) || a_rc=$?
    else
      h_out="FAIL: the legacy pipeline environment is missing. Build it with: bash legacy_data/run_pipeline.sh venv"
      h_rc=1
      a_out="FAIL: not run, for the same reason"
      a_rc=1
    fi
    out="$(printf '%s\n── honours flags ──\n%s\n── member-data audits ──\n%s' "${out}" "${h_out}" "${a_out}")"
    (( g_rc == 0 && ri_rc == 0 && h_rc == 0 && a_rc == 0 )) || rc=1
  fi
  realdata_invariants_verdict "$out" "$rc" "$mirror_only" \
    "the local legacy_members are entirely mirror-derived; load the authoritative member data, or leave this check to --staging, which reads staging's copy."
}

# realdata_invariants_verdict <output> <rc> <mirror-only 0|1> <mirror-only advice>
# The verdict both sources share: the PII self-check over whatever output was
# produced, before any of it is printed, then the mirror-only verdict, then the
# checks' own status.
#
# A mirror-only load is reported as skipped, "prerequisite not loaded": the
# structural gates it can satisfy passed, and the legal-name and honor gates had
# nothing to judge. That is not a failure of the run, and it is never a pass
# either: the production deploy and the pre-cutover checklist block on the gate
# script's non-zero exit.
realdata_invariants_verdict() {
  local out="$1" rc="$2" mirror_only="$3" advice="$4"
  if grep -q '@' <<< "${out}"; then
    echo "ERROR: real-data invariant output contains an '@' (possible PII leak); withholding it and refusing to pass." >&2
    return 1
  fi
  printf '%s\n' "${out}"
  if (( mirror_only == 1 )); then
    echo "  prerequisite not loaded: the legacy_members are entirely mirror-derived, so the legal-name and honor gates were not judged."
    echo "  Recommendation: ${advice}"
    return 77
  fi
  return "${rc}"
}

# -----------------------------------------------------------------------------
# The staging rows (--staging only). Each reads staging and writes nothing there,
# never targets production, and fails without running when its preflight found
# what it needs missing. These are the only gates exempt from the offline rule,
# because reaching the staging estate is their purpose.
# -----------------------------------------------------------------------------

# The live-AWS adapter smoke, pinned to staging whatever the shell exports: the
# same read-only tier the testing rules allow to reach AWS (identity and
# parameter reads, a KMS signature).
gate_staging_aws_smoke() {
  staging_blocked staging-aws-smoke && return 1
  env -u DEPLOYED_BASE_URL -u SMOKE_TARGET_ENV \
    npm run test:smoke -- --target "$STAGING_SMOKE_TARGET_ENV"
}

# The whole-population invariants, run on the staging host against its live
# database opened read-only. Only counts and PASS/FAIL lines come back.
gate_staging_realdata_invariants() {
  staging_blocked staging-realdata-invariants && return 1
  local out rc=0 mirror_only=0
  out="$(bash scripts/realdata-staging.sh invariants)" || rc=$?
  out="$(printf '── reconciliation, field and referential-integrity invariants, on staging ──\n%s' "${out}")"
  (( rc == 78 )) && mirror_only=1
  realdata_invariants_verdict "$out" "$rc" "$mirror_only" \
    "staging's database is not carrying the authoritative load; an operator's staging deploy with --all-data loads it."
}

# The route smoke against the staging site. GETs only: its one POST is gated to
# a production target, which this row never is.
gate_staging_route_smoke() {
  staging_blocked staging-route-smoke && return 1
  env -u X_ORIGIN_VERIFY_SECRET \
    BASE_URL="${STAGING_URL}" SMOKE_ENV="$STAGING_ROUTE_SMOKE_ENV" \
    bash scripts/smoke-local.sh
}

# The anonymous browser check against staging: page loads only, no sign-in, and
# the browser's policy-violation report POST aborted before it is sent.
gate_staging_browser() {
  staging_blocked staging-browser && return 1
  env -u DEPLOYED_BASE_URL bash scripts/test-deployed.sh --target "$STAGING_BROWSER_TARGET"
}

# Secret scan, matching CI's gitleaks job. The scan itself lives in a script of
# its own so the pre-commit hook reaches the same check rather than a copy of it;
# that script returns 77 when no scanner is installed, which this runner reports
# as SKIP. --quick passes --skip-ok, as the fast loop always has, so a machine
# without a scanner is not blocked from committing; the push gate still scans.
gate_secret_scan() {
  if (( QUICK == 1 )); then
    bash scripts/ci/secret_scan.sh --skip-ok
  else
    bash scripts/ci/secret_scan.sh
  fi
}

# Dependency audit (audit-ci --moderate). Report-only: an advisory is published
# upstream on its own schedule, so it can arrive on a commit that changed nothing,
# and patching is the maintainer's call on the operational cadence rather than
# something a run forces. The gate always passes; an advisory, or a registry it
# could not reach, prints a WARNING line that the end-of-run notices collect.
gate_audit() {
  local out rc
  out=$(npm run audit 2>&1)
  rc=$?
  printf '%s\n' "$out"
  (( rc == 0 )) && return 0
  # Registry-unreachable signatures: audit-ci surfaces a failed/empty registry
  # response as "code undefined", and npm's own fetch errors carry the endpoint
  # or connection messages. None of these strings appear in a real advisory report.
  if grep -qiE 'code undefined|audit endpoint returned an error|security/audits/[a-z]+ failed|request to .*registry.* failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|fetch failed' <<< "$out"; then
    echo "WARNING: dependency audit not checked: the npm registry audit endpoint was unreachable."
  else
    echo "WARNING: dependency audit reports advisories (above); report-only, patch on your own schedule."
  fi
  return 0
}

# The legacy-mirror suite runs here under pytest, which would otherwise write into
# legacy_data/ (a .pytest_cache directory there, since its rootdir resolves to
# legacy_data, plus __pycache__ bytecode), landing build artifacts in the
# real-data tree. PYTHONPYCACHEPREFIX redirects every bytecode write to a
# throwaway temp dir outside the tree, and -p no:cacheprovider disables the pytest
# cache, so the gate leaves legacy_data/ byte-for-byte untouched. Any change to
# this invocation must preserve that (verify with the fingerprint guard). The
# legacy-data pipeline suite itself runs in the clean room, as the push gate runs
# it.
#
# It runs under the legacy pipeline's own environment, which carries the same
# requirements file CI's pytest job installs. This runner never builds it: the
# environment lives inside legacy_data/, which no test-runner entry point writes.
# The seeder's environment is never borrowed either: the two are kept apart by
# the interpreter contract in scripts/lib/python-env.sh.
pipeline_python() {
  # shellcheck source=scripts/lib/python-env.sh
  (source scripts/lib/python-env.sh && footbag_python pipeline fail 2>/dev/null)
}

run_legacy_pytest() {
  local py="$1"; shift
  PYTHONPYCACHEPREFIX="${LOG_DIR}/pytest-pycache" "$py" -m pytest "$@" -q -p no:cacheprovider
}

# Opt-in only: the push gate never runs this suite and its code is retired at go-live.
gate_legacy_mirror() {
  local py
  if ! py="$(pipeline_python)"; then
    echo "  the legacy pipeline environment is missing — skipping. Build it with: bash legacy_data/run_pipeline.sh venv"
    return 77
  fi
  run_legacy_pytest "$py" legacy_data/legacy_mirror/tests/
}

# =============================================================================
# THE RUN.
# =============================================================================
run_sequence() {
  if (( STAGING == 1 )); then
    staging_sequence
  fi
  local_sequence
}

echo "→ run_all_tests.sh starting (mode: $(mode_label))"

run_sequence

# The whole report first: the gate table, the notices, what this run did not
# check, and the failure details last, so a reader at the end of an hour of
# output finds each failing assertion just above the verdict rather than a
# screen or more away. Every exit in final_verdict ends the run, and each used to
# come before part of the report: the real-data guard discarded an hour of
# results over a condition that says nothing about them, and a failed run never
# reached the list of what it had skipped. Nothing after this point prints
# anything a reader needs except the verdict.
summarize
print_notices
print_not_checked
dump_failures
final_verdict
