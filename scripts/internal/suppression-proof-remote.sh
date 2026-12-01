# shellcheck shell=bash
# suppression-proof-remote.sh -- root-side half of
# scripts/verify-prod-email.sh --suppression-proof.
#
# Runs one phase of the hard-bounce suppression proof (dist/runSuppressionProof.js)
# inside the web container against the live stack. Its GATE: lines stream back
# on stdout for the operator to read; a phase that fails is reported to the
# caller's closing report as an error naming the phase, so the run's verdict
# never rests on a line scrolled past.
#
# Receives on the stream, after the sudo password and
# scripts/lib/closing-report-remote.sh:
#   PROOF_PHASE    setup, check, or delete (the caller's cleanup, which deletes
#                  the member when a run stops before the check deleted it)
#   PROOF_ADDRESS  the labelled bounce-simulator address the member holds

: "${PROOF_PHASE:?the suppression proof half requires PROOF_PHASE}"
: "${PROOF_ADDRESS:?the suppression proof half requires PROOF_ADDRESS}"

case "$PROOF_PHASE" in
  setup|check|delete) : ;;
  *) crr_error "unknown suppression proof phase '${PROOF_PHASE}'"; crr_finish ;;
esac

cd /srv/footbag || { crr_error "no live install at /srv/footbag"; crr_finish; }

phase_rc=0
docker compose --env-file /srv/footbag/env \
  -f docker/docker-compose.yml -f docker/docker-compose.prod.yml \
  exec -T web node dist/runSuppressionProof.js "$PROOF_PHASE" --address "$PROOF_ADDRESS" </dev/null \
  || phase_rc=$?

if (( phase_rc != 0 )); then
  crr_error "the suppression proof's ${PROOF_PHASE} phase failed (exit ${phase_rc}); its GATE: lines above say which step"
fi
crr_finish
