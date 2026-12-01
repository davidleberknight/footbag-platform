# scripts/lib/terraform-instance-guard.sh
#
# The refusal of a saved plan that deletes or replaces the web instance, shared
# by every script that applies a plan it made itself: scripts/terraform-apply.sh
# and the scripts that own one change's exact-change gate and apply their own
# saved plan.
#
# The instance's name and key pair are force-new, so an innocent-looking edit to
# either, a provider upgrade that changes a default, or a taint plans the
# instance for replacement, and the plan says so in one line among many. Its disk
# holds the member database between backups and everything a backup does not
# carry, so it is replaced by one route only, scripts/bootstrap-host.sh
# --replace-instance, which snapshots it first, and destroyed outright by none.
# A plan that cannot be read is refused rather than assumed safe.
#
# Sourced, not run. It sets no trap and exits nothing; each caller reports and
# exits in its own way.
#
#   tfig_instance_deletes <address> <plan-json> [<plan-text-log>]
#       Sets TFIG_DELETES to the plan's delete actions on <address> joined by
#       "+" ("delete", "delete+create", "create+delete"), or empty when the plan
#       deletes nothing there. Reads the JSON with jq when jq is installed and
#       the JSON is not empty; otherwise the human-readable plan log, written
#       with -no-color. Returns 1, with TFIG_ERROR set, when neither can be read.
#
#   tfig_refuse_instance_change <address> <deletes> <replace-address> <target>
#       Returns 0 when <deletes> is empty, or is a replacement and this run is
#       the replacement route (<replace-address> equals <address>). Otherwise
#       sets TFIG_REFUSAL to a one-line reason and TFIG_REFUSAL_DETAIL to the
#       explanation, and returns 1. The caller lists the reason as its error,
#       prints the explanation on stderr, and stops.

tfig_instance_deletes() {
  local address="$1" plan_json="${2:-}" plan_log="${3:-}" status
  TFIG_DELETES=""
  TFIG_ERROR=""
  if command -v jq >/dev/null 2>&1 && [[ -n "$plan_json" ]]; then
    if ! TFIG_DELETES="$(printf '%s' "$plan_json" | jq -r --arg a "$address" '
        .resource_changes[]?
        | select(.address == $a and ((.change.actions // []) | index("delete")))
        | (.change.actions | join("+"))
      ')"; then
      TFIG_DELETES=""
      TFIG_ERROR="could not read the saved plan to check it for a change to ${address}."
      return 1
    fi
    return 0
  fi
  if [[ -z "$plan_log" ]]; then
    TFIG_ERROR="could not read the saved plan to check it for a change to ${address}: jq is not installed and no plan text was kept."
    return 1
  fi
  # grep exits 1 on no match and 2 when it cannot read the file; only the
  # second is a failure here.
  status=0
  TFIG_DELETES="$(grep -E "^[[:space:]]*# ${address//./\\.} (will be destroyed|must be replaced|is tainted, so must be replaced)" "$plan_log")" \
    || status=$?
  if (( status > 1 )); then
    TFIG_DELETES=""
    TFIG_ERROR="could not read the plan text to check it for a change to ${address}."
    return 1
  fi
  # The text form names a replacement and a destroy differently; carry which.
  if [[ -n "$TFIG_DELETES" ]]; then
    if grep -q 'will be destroyed' <<< "$TFIG_DELETES"; then TFIG_DELETES="delete"; else TFIG_DELETES="delete+create"; fi
  fi
  return 0
}

tfig_refuse_instance_change() {
  local address="$1" deletes="$2" replace_addr="$3" target="$4"
  TFIG_REFUSAL=""
  TFIG_REFUSAL_DETAIL=""
  [[ -z "$deletes" ]] && return 0
  if [[ "$replace_addr" != "$address" ]]; then
    TFIG_REFUSAL="this plan would ${deletes//+/ and } ${address}."
    TFIG_REFUSAL_DETAIL="       The instance's disk holds the member database between backups and
       everything a backup does not carry, so it is replaced only by
         bash scripts/bootstrap-host.sh --target ${target} --replace-instance
       which snapshots it first, and never destroyed by an apply. Find what
       forces the replacement in the plan above (a changed name or key pair,
       a taint) and undo it. Nothing has been applied."
    return 1
  fi
  if [[ "$deletes" != "delete+create" && "$deletes" != "create+delete" ]]; then
    TFIG_REFUSAL="this plan would destroy ${address} without recreating it (${deletes})."
    TFIG_REFUSAL_DETAIL="       The replacement route replaces the instance; it never removes it.
       Nothing has been applied."
    return 1
  fi
  return 0
}
