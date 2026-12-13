---
paths:
  - "scripts/**"
  - "deploy_to_aws.sh"
  - "run_dev.sh"
  - "run_all_tests.sh"
  - "legacy_data/*.sh"
  - "freestyle/*.sh"
---

# Script closing report

Every script a person or a runner invokes ends with one closing report that states every error
and warning the run met, and its exit status follows from them: non-zero when any is an error,
zero otherwise with the warnings still listed. A problem shown mid-stream and then followed by
success is a failed check.

The exit status means the same in every script, so a caller or a test can branch on it:

- 0: done, or every check passed; warnings may still be listed.
- 1: failed. A check found a problem, a step failed, or the script could not finish, including a
  refusal after it looked at the environment (`cr_die`, `die`).
- 2: the invocation is refused before any work: an unknown or malformed flag or argument, a
  missing or invalid `--target`, flags that conflict, or an environment variable holding a value
  the script does not accept.
- 3: finished, but the outcome is pending or not proved (`cr_finish_with 3 PENDING`).
- 77: a gate that did not run, which the full test runner reports as SKIP.
- 129, 130, 143: interrupted by a hang-up, an interrupt or a terminate signal.

Any other status is the script's own, and its header lists it with its meaning. No script exits
126 or 127, which the shell reports for a command it could not run.

- Collect, never drop: what the script finds itself, every tolerated failure with the tool's own
  message, and what the tools it runs print — a package manager's scriptlet errors and warnings,
  a service's error lines since the run began, a remote half's errors. Output streamed to the
  terminal and never harvested is a dropped problem.
- A step whose failure is expected is reported as a warning with its message, never swallowed
  with `|| true`, `2>/dev/null` or an "expected" echo.
- The closing line names what was proven and what was not; it never claims an outcome nothing
  checked.
- A warning is something the operator must act on, so a clean run of a healthy tree reports
  none. An outcome the operator asked for (a rebuild replacing the database, a mode that skips a
  stage) is `cr_proved` or `cr_unproved`, never `cr_warn`. A no-op that recurs on every clean run
  is removed where it starts (a dead override row, a stale print), not reported. Nothing a passing
  or informational step prints under `cr_run` matches `FOOTBAG_NOTICE_GRAMMAR`
  (`scripts/lib/verdict-banner.sh`).
- A freshness check compares git history (the last commit to touch each side, and uncommitted
  changes), never file modification times, which a checkout rewrites
  (`check_canonical_freshness` in `scripts/deploy-to-aws.sh`).
- The verdict answers the question the operator reads it for. Where DONE or DONE WITH WARNINGS
  does not, as for a deploy (is the release live?), steps record how far the run got with
  `cr_fact` and the script sets its verdict with `cr_verdict_with`
  (`scripts/lib/deploy-verdict.sh`).
- A remote half reports its problems to its caller, which lists them in its own report. The
  caller sends `scripts/lib/closing-report-remote.sh` on the stream after the password line and
  the `%q` values, ahead of the half; the half reports with `crr_error` and `crr_warn` and ends
  with `crr_finish`. A stdout contract (KEY=VALUE lines, a boot id) is read only from output the
  marked lines cannot interleave with.
- A script that runs another script on the library gets the child's problems in its own report
  (`FOOTBAG_CR_REPORT_TO`). A child that needs the terminal runs directly, never inside `cr_run`;
  hand off with a child call, never `exec`, which skips the report. A check that only decides a
  step's state runs with `FOOTBAG_CR_REPORT_TO` pointed at a private file, so its failure is the
  step's state and not the caller's error (`bh_probe_report` in
  `scripts/internal/bootstrap-host-steps.sh`).
- A script on the library sets no EXIT, INT, TERM or HUP trap of its own: it registers cleanup
  with `cr_cleanup`, an interrupt-only undo reads `cr_exit_status`, and a deliberate non-zero end
  that is not an error, such as a pending status a caller branches on, uses
  `cr_finish_with <status> <word>`. `cr_error` records and does not exit; a refusal still exits.
- Tolerate only the failure a tool documents: `|| [[ $? == 1 ]]` for grep or diff, never `|| true`.
- `cr_run` and `cr_tolerate` keep the command's whole output on disk while the run lasts, so a
  command whose output can carry a secret never goes through them; it goes through
  `cr_run_marked` or `cr_tolerate_marked`, which keep only the marked lines
  (`.claude/rules/script-secret-safety.md`).
- The mechanism is `scripts/lib/closing-report.sh` (and `closing-report-remote.sh` for a remote
  half); `scripts/ci/check_closing_report.sh` refuses an in-scope script that does not use it, and
  its header owns the scope, the exemptions and the shrink-only baseline. A runbook verdict script
  whose single verdict line already decides its exit may stay on the baseline.
