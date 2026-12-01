#!/usr/bin/env bash
# shellcheck shell=bash
# migration-preflight-remote.sh -- may this host's database take this migration?
#
# Sent on the stream ahead of the code deploy's remote half, which calls it on
# production before anything is promoted; defines and runs nothing. Every read
# here is read-only, and a refusal leaves the host exactly as it was: the
# previous release still serving, nothing stopped, nothing migrated.
#
# Two questions, both production-only:
#
#   - Is the database production's own, not a copy of production? A copy has
#     every credential and payment-provider identifier stripped, so it never
#     stands in for production. A marker that cannot be read is refused too.
#   - For a pre-live one-off migration (MIGRATION_ONE_OFF=1, a file written
#     outside the tree, sent by scripts/deploy-migrate.sh), is production still
#     before launch? Only while the production-live marker reads exactly
#     "false" and the cutover has not happened: both cutover markers, the env
#     file's and the database's, read by the cutover guard sent ahead of this
#     on the same stream, must be definitely absent. The guard lets an
#     unreadable database marker through for the rebuild it was written for;
#     the one-off does not.
#
# Reads from the caller's shell: MIGRATION_ONE_OFF, and, from the cutover
# guard, CUTOVER_GUARD_RAN and CUTOVER_GUARD_DB_MARKER.

# migration_preflight <db-file> <aws-profile> <aws-region>
#
# Returns 0 when the migration may go on, 1 after printing why it may not.
migration_preflight() {
  local db="$1" profile="$2" region="$3" mark live

  [[ -f "$db" ]] || {
    echo "ERROR: no database at ${db}; nothing to migrate. Nothing was promoted." >&2
    return 1
  }
  if ! mark="$(sqlite3 -readonly "$db" \
      "SELECT COUNT(*) FROM system_config WHERE config_key = 'production_copy';" 2>&1)" \
     || [[ ! "$mark" =~ ^[0-9]+$ ]]; then
    echo "ERROR: could not read whether ${db} is a copy of production (${mark})." >&2
    echo "       Refusing to migrate; nothing was promoted." >&2
    return 1
  fi
  if (( mark > 0 )); then
    echo "ERROR: ${db} is a copy of production, not production's own database." >&2
    echo "       Refusing to migrate it in place; nothing was promoted." >&2
    return 1
  fi

  [[ "${MIGRATION_ONE_OFF:-0}" == "1" ]] || return 0

  if [[ "${CUTOVER_GUARD_RAN:-}" != "1" ]]; then
    echo "ERROR: the cutover guard did not run in this shell, so a one-off migration" >&2
    echo "       cannot be shown to be before the cutover. Nothing was promoted." >&2
    return 1
  fi
  if [[ "${CUTOVER_GUARD_DB_MARKER:-}" != "absent" ]]; then
    echo "ERROR: the database's cutover marker reads '${CUTOVER_GUARD_DB_MARKER:-}', not absent," >&2
    echo "       so a one-off migration cannot be shown to be before the cutover." >&2
    echo "       Nothing was promoted." >&2
    return 1
  fi
  if ! live="$(AWS_PROFILE="$profile" aws ssm get-parameter --region "$region" \
      --name /footbag/production/app/production_live \
      --query 'Parameter.Value' --output text 2>&1)"; then
    echo "ERROR: could not read the production-live marker: ${live}" >&2
    echo "       Nothing was promoted." >&2
    return 1
  fi
  if [[ "$live" != "false" ]]; then
    echo "ERROR: the production-live marker reads '${live}', not 'false'. A one-off" >&2
    echo "       migration runs on production only before launch. Nothing was promoted." >&2
    return 1
  fi
  echo "    pre-live one-off: production-live marker false, no cutover recorded"
  return 0
}
