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
#   - For a committed migration, was it rehearsed: applied on staging, with the
#     same bytes, to a copy of production? Staging's code deploy publishes each
#     such application, once staging is back up and answering, to
#     /footbag/staging/app/rehearsals/<migration>. A
#     declared skip (SKIP_REHEARSAL_REASON, from deploy-migrate.sh
#     --skip-rehearsal) lets one through, named in the run's report.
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

# migration_rehearsed <aws-profile> <aws-region>
#
# Returns 0 when staging's rehearsal record for MIGRATION_NAME carries
# MIGRATION_CHECKSUM, or the skip was declared; 1 after printing why not. Only
# the parameter's own not-found means "no rehearsal"; any other failed read is
# refused with the tool's words.
migration_rehearsed() {
  local profile="$1" region="$2" name="${MIGRATION_NAME%.sql}" record err sum copied applied
  if [[ -n "${SKIP_REHEARSAL_REASON:-}" ]]; then
    echo "    rehearsal skipped as declared: ${SKIP_REHEARSAL_REASON}"
    echo "---FOOTBAG-MIGRATION--- REHEARSAL-SKIPPED ${SKIP_REHEARSAL_REASON}"
    return 0
  fi
  err="$(mktemp)"
  if ! record="$(AWS_PROFILE="$profile" aws ssm get-parameter --region "$region" \
        --name "/footbag/staging/app/rehearsals/${name}" --query Parameter.Value --output text 2>"$err")"; then
    if grep -q 'ParameterNotFound' "$err"; then
      echo "ERROR: ${MIGRATION_NAME} has no rehearsal: it was never applied on staging to a copy of" >&2
      echo "       production. Copy production to staging, apply it there, then re-run; or declare" >&2
      echo "       the skip with --skip-rehearsal \"<reason>\". Nothing was promoted." >&2
    else
      echo "ERROR: could not read the rehearsal record of ${MIGRATION_NAME}: $(tail -n 1 "$err")." >&2
      echo "       Nothing was promoted." >&2
    fi
    rm -f "$err"
    return 1
  fi
  rm -f "$err"
  read -r sum copied applied <<< "$record"
  if [[ "$sum" != "${MIGRATION_CHECKSUM:-}" ]]; then
    echo "ERROR: ${MIGRATION_NAME} was rehearsed on staging with other bytes than these (the file" >&2
    echo "       changed after the rehearsal). Rehearse this version on a fresh production copy," >&2
    echo "       then re-run. Nothing was promoted." >&2
    return 1
  fi
  echo "    rehearsed on staging ${applied:-at an unrecorded time}, on the production copy of ${copied:-an unrecorded date}"
  echo "---FOOTBAG-MIGRATION--- REHEARSED ${copied:-} ${applied:-}"
  return 0
}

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

  if [[ "${MIGRATION_ONE_OFF:-0}" != "1" ]]; then
    migration_rehearsed "$profile" "$region"
    return
  fi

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
