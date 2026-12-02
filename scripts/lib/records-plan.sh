# shellcheck shell=bash
#
# scripts/lib/records-plan.sh -- a read-only plan of one Terraform tree, sorted
# into what a records-only apply may carry and what it may not.
#
# Sourced, never run. A script that changes DNS records through
# scripts/terraform-apply.sh --dns-records-only learns only at the apply, after
# its own work and its own typed confirmation, that the tree holds something
# else, and the apply then refuses. This lets such a script ask first, before it
# writes or confirms anything, and name the command that clears the backlog.
#
# The sort is the one terraform-apply.sh --dns-records-only applies to the saved
# plan it is about to apply: a change is judged on its resource type and its
# actions together, and only a Route 53 record created or updated in place is a
# record edit. A replacement or a destroy of a record is not, since either takes
# a name out of the zone for a moment.
#
#   records_plan_read <terraform-bin> <terraform-dir>
#       Plans the tree into a mode-600 saved plan, reads it as JSON, and shreds
#       the plan before returning. Takes no state lock and asks for nothing, so
#       it changes nothing and can run beside another plan. Sets:
#         RECORDS_PLAN_OTHER          each change that is not a Route 53 record,
#                                     one per line: "  <actions>  <address>"
#         RECORDS_PLAN_RECORD_OTHER   each Route 53 record replaced or deleted,
#                                     in the same form
#         RECORDS_PLAN_RECORDS        each record created or updated in place
#       Returns 1, with terraform's own words on stderr, when the plan cannot be
#       made or read; the three lists are then empty and mean nothing.
#
#   records_plan_cleanup
#       Shreds whatever a read stopped part way left behind. A script on the
#       closing-report library registers it with cr_cleanup before the first read.
#
# The tree must already be initialised, as any earlier apply leaves it.

RECORDS_PLAN_OTHER=""
RECORDS_PLAN_RECORD_OTHER=""
RECORDS_PLAN_RECORDS=""
_RECORDS_PLAN_DIR=""

records_plan_cleanup() {
  local f
  [[ -n "$_RECORDS_PLAN_DIR" && -d "$_RECORDS_PLAN_DIR" ]] || return 0
  for f in "$_RECORDS_PLAN_DIR"/*; do
    [[ -f "$f" ]] || continue
    # shred names its own failure on stderr; the file is then removed anyway.
    shred -u "$f" || rm -f "$f"
  done
  rmdir "$_RECORDS_PLAN_DIR"
  _RECORDS_PLAN_DIR=""
}

records_plan_read() {
  local tf_bin="$1" tf_dir="$2" plan log err plan_json rc=0
  RECORDS_PLAN_OTHER=""
  RECORDS_PLAN_RECORD_OTHER=""
  RECORDS_PLAN_RECORDS=""

  # The saved plan is a zip holding a full copy of state, every resolved value
  # in the clear, so it lives in a directory only this user can read and is
  # shredded on the way out.
  _RECORDS_PLAN_DIR="$(umask 077 && mktemp -d "${TMPDIR:-/tmp}/footbag-records-plan.XXXXXX")" || {
    echo "could not make a private directory for the plan" >&2
    return 1
  }
  plan="${_RECORDS_PLAN_DIR}/plan"
  log="${_RECORDS_PLAN_DIR}/plan.log"
  err="${_RECORDS_PLAN_DIR}/show.err"

  if ! "$tf_bin" -chdir="$tf_dir" plan -input=false -lock=false -no-color -out="$plan" > "$log" 2>&1; then
    cat "$log" >&2
    records_plan_cleanup
    return 1
  fi
  if ! plan_json="$("$tf_bin" -chdir="$tf_dir" show -json "$plan" 2>"$err")"; then
    cat "$err" >&2
    records_plan_cleanup
    return 1
  fi
  records_plan_cleanup

  # shellcheck disable=SC2016  # jq programs, not shell expansion
  RECORDS_PLAN_OTHER="$(printf '%s' "$plan_json" | jq -r '
      .resource_changes[]?
      | select(.change.actions != ["no-op"] and .change.actions != ["read"])
      | select(.type != "aws_route53_record")
      | "  \(.change.actions | join("+"))  \(.address)"')" || rc=1
  RECORDS_PLAN_RECORD_OTHER="$(printf '%s' "$plan_json" | jq -r '
      .resource_changes[]?
      | select(.change.actions != ["no-op"] and .change.actions != ["read"])
      | select(.type == "aws_route53_record")
      | select(.change.actions != ["create"] and .change.actions != ["update"])
      | "  \(.change.actions | join("+"))  \(.address)"')" || rc=1
  RECORDS_PLAN_RECORDS="$(printf '%s' "$plan_json" | jq -r '
      .resource_changes[]?
      | select(.type == "aws_route53_record")
      | select(.change.actions == ["create"] or .change.actions == ["update"])
      | "  \(.change.actions | join("+"))  \(.address)"')" || rc=1
  if (( rc != 0 )); then
    echo "the saved plan could not be read as JSON" >&2
    RECORDS_PLAN_OTHER="" RECORDS_PLAN_RECORD_OTHER="" RECORDS_PLAN_RECORDS=""
    return 1
  fi
  return 0
}
