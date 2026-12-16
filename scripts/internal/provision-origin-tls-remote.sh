#!/usr/bin/env bash
# Root-side body of scripts/provision-origin-tls.sh, and of the origin TLS step
# of scripts/bootstrap-host.sh. Never run directly: it expects the assignments
# its caller emits ahead of it on the same stdin stream, after the sudo password
# line and scripts/lib/closing-report-remote.sh, and it runs as root because
# the caller pipes it into sudo.
#
# Required shell variables (the caller's prepended assignments):
#   MODE             status | issue | renew | restore
#   ORIGIN_HOST      origin.<domain>, the name the certificate is for
#   ROLE_ARN         the role certbot assumes to write the DNS-01 challenge,
#                    which also keeps the certificate's copy
#   FOOTBAG_ENV_VAL  the environment, which names the host's AWS profiles, the
#                    copy's parameters and the key that encrypts them
#   AWS_REGION_VAL   the region the copy's parameters live in (all but status)
# And, for an issue, what the public certificate logs show:
#   CERTS_THIS_WEEK  how many certificates the name was issued in seven days;
#                    empty when the logs could not be read
#   CERTS_FREE_AT    at the limit, when the count falls below it
#
# What it marks on stdout for the caller, one line each:
#   ---FOOTBAG-ISSUED--- new|existing           (issue)
#   ---FOOTBAG-RESTORED--- new|existing         (restore)
#   ---FOOTBAG-FINGERPRINT-BEFORE--- <sha256>   what nginx served before (renew)
#   ---FOOTBAG-FINGERPRINT-DISK--- <sha256>     the certificate on disk
#   ---FOOTBAG-FINGERPRINT-SERVED--- <sha256>   the one nginx serves on 443
#   ---FOOTBAG-FINGERPRINT-COPY--- <sha256>     the copy's fingerprint (issue,
#                                               renew, restore)
#   ---FOOTBAG-NOT-AFTER--- <ISO 8601 time>     the certificate's expiry
#   ---FOOTBAG-CERTBOT-OFFERED--- <version>     the certbot the host's
#                                               repositories offer, when it
#                                               is not installed (status)
#
# The issue mode owns the host side in one elevated shell, because the parts
# are one operation: a certificate with no renewal expires in silence, and a
# renewal with no reload leaves nginx serving the old certificate until it
# expires, which CloudFront answers with 502 to every visitor once the hop is
# https-only. Nothing it issued is removed on failure; the rehearsal
# certificate from Let's Encrypt's staging authority is deleted once issued,
# because no listener may ever serve it.
#
# The copy. After every issue and renewal the host writes the certificate's
# lineage to Parameter Store under /footbag-host/<env>/origin-tls/, through the
# challenge role: the full chain, the private key, the ACME account the renewal
# configuration names and that configuration, then the fingerprint, last, so a
# fingerprint that matches says every value before it was written. A second
# deploy hook does it after each renewal, run after the reload hook; the issue
# mode runs it itself, so the first copy never depends on how certbot treats
# its hooks directory on a first issue.
#
# The restore mode gives a fresh instance the existing certificate with no new
# issue, because Let's Encrypt allows five duplicates per name per week and a
# rebuild must never spend them: it installs certbot, the profile, the timer's
# environment and both hooks as the issue mode does, rebuilds certbot's layout
# from the copy, restarts nginx onto it, and proves it serves it and that a
# dry-run renewal passes. A host already holding the copied certificate changes
# nothing. One holding an older certificate for the same name, as a host
# restored from a snapshot taken before a renewal does, has that lineage moved
# aside under superseded/ and the copy restored; any other certificate is
# refused, never overwritten.

set -euo pipefail

: "${MODE:?remote half requires MODE}"
: "${FOOTBAG_ENV_VAL:?remote half requires FOOTBAG_ENV_VAL}"
# The status mode also runs before the origin record exists, with both empty.
if [[ "$MODE" != status ]]; then
  : "${ORIGIN_HOST:?remote half requires ORIGIN_HOST}"
  : "${ROLE_ARN:?remote half requires ROLE_ARN}"
  : "${AWS_REGION_VAL:?remote half requires AWS_REGION_VAL}"
fi
ORIGIN_HOST="${ORIGIN_HOST:-}"
ROLE_ARN="${ROLE_ARN:-}"
AWS_REGION_VAL="${AWS_REGION_VAL:-}"

LE_DIR="${ORIGIN_TLS_LE_DIR:-/etc/letsencrypt}"
# Where the compose file mounts the certificate directories inside nginx.
LE_MOUNT=/etc/letsencrypt
LIVE="${LE_DIR}/live/origin"
HOOK_DIR="${LE_DIR}/renewal-hooks/deploy"
HOOK="${HOOK_DIR}/footbag-nginx-reload"
# certbot runs the hooks in this directory in name order, so the copy, named
# after the reload, writes only a certificate nginx already took up.
COPY_HOOK="${HOOK_DIR}/footbag-store-copy"
AWS_CONFIG="${ORIGIN_TLS_AWS_CONFIG:-/root/.aws/config}"
AWS_CREDENTIALS="${ORIGIN_TLS_AWS_CREDENTIALS:-/root/.aws/credentials}"
DROPIN_DIR="${ORIGIN_TLS_SYSTEMD_DIR:-/etc/systemd/system}/certbot-renew.service.d"
PROFILE="footbag-${FOOTBAG_ENV_VAL}-origin-tls"
SOURCE_PROFILE="footbag-${FOOTBAG_ENV_VAL}-source-profile"
COPY_PREFIX="/footbag-host/${FOOTBAG_ENV_VAL}/origin-tls"
KMS_ALIAS="alias/footbag-${FOOTBAG_ENV_VAL}"
# How long nginx has to come back healthy after a restart, in seconds.
HEALTH_WAIT="${ORIGIN_TLS_HEALTH_WAIT:-60}"
# The overrides above exist so the half can run against scratch paths under
# test; a run that uses one proves nothing about a host, and says so.
[[ -n "${ORIGIN_TLS_LE_DIR:-}${ORIGIN_TLS_AWS_CONFIG:-}${ORIGIN_TLS_AWS_CREDENTIALS:-}${ORIGIN_TLS_SYSTEMD_DIR:-}${ORIGIN_TLS_HEALTH_WAIT:-}" ]] \
  && echo "SYNTHETIC: origin TLS paths overridden -- this run proves nothing about a host." >&2

umask 077
tmpdir="$(mktemp -d)"
# The restore holds the copy's secrets here while it rebuilds the layout.
trap 'find "$tmpdir" -type f -exec shred -u {} + ; rm -rf "$tmpdir"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

DNF_ERRORS='^Error|No match for argument|Problem:'
DNF_WARNINGS='^Warning'
CERTBOT_ERRORS='^An unexpected error|^Error|Some challenges have failed|Failed|[Uu]nauthorized'
CERTBOT_WARNINGS='^WARNING|Warning:'
SYSTEMD_ERRORS='[Ff]ailed'
SYSTEMD_WARNINGS='^Warning'

# timer_state is-enabled|is-active
# What systemctl says of the renewal timer. Its exit status only repeats the
# state it prints (non-zero for disabled or inactive), so the printed word is
# the answer, and a read that prints nothing says so.
timer_state() {
  local out rc=0
  out="$(systemctl "$1" certbot-renew.timer 2>/dev/null)" || rc=$?
  printf '%s' "${out:-unreadable (exit ${rc})}"
}

nginx_container() {
  docker ps -q --filter "label=com.docker.compose.service=nginx" --filter status=running | head -n 1
}

# The SHA-256 fingerprint of a certificate on stdin, colons removed, or nothing.
fingerprint() {
  openssl x509 -noout -fingerprint -sha256 2>/dev/null | sed -n 's/^.*Fingerprint=//p' | tr -d ':'
}
disk_fingerprint() {
  [[ -r "${LIVE}/cert.pem" ]] || return 0
  fingerprint < "${LIVE}/cert.pem"
}
served_fingerprint() {
  openssl s_client -connect 127.0.0.1:443 -servername "$ORIGIN_HOST" </dev/null 2>/dev/null | fingerprint
}
not_after() {
  [[ -r "${LIVE}/cert.pem" ]] || return 0
  openssl x509 -noout -enddate -dateopt iso_8601 -in "${LIVE}/cert.pem" 2>/dev/null | sed -n 's/^notAfter=//p'
}

# The certificate on disk names the origin, came from Let's Encrypt's
# production authority, and has more than a third of its lifetime left. A third
# rather than a fixed number of days, because Let's Encrypt is shortening the
# lifetime it issues, and a re-run must not re-issue a healthy certificate.
# cert_end_epoch <file>: the certificate's expiry in epoch seconds, or nothing.
cert_end_epoch() {
  local end
  [[ -r "$1" ]] || return 0
  end="$(openssl x509 -noout -enddate -dateopt iso_8601 -in "$1" 2>/dev/null)" || return 0
  # An unreadable expiry prints nothing, which the caller refuses on.
  date -u -d "${end#notAfter=}" +%s 2>/dev/null || return 0
}

# cert_names_host <file>: the certificate names ORIGIN_HOST.
cert_names_host() {
  local out
  out="$(openssl x509 -noout -checkhost "$ORIGIN_HOST" -in "$1" 2>/dev/null)" || return 1
  grep -q 'does match' <<<"$out"
}

certificate_holds() {
  local host_check issuer start end s e
  [[ -r "${LIVE}/cert.pem" ]] || return 1
  # A certificate openssl cannot read does not hold.
  host_check="$(openssl x509 -noout -checkhost "$ORIGIN_HOST" -in "${LIVE}/cert.pem" 2>/dev/null)" || return 1
  grep -q 'does match' <<<"$host_check" || return 1
  start="$(openssl x509 -noout -startdate -dateopt iso_8601 -in "${LIVE}/cert.pem" 2>/dev/null)" || return 1
  end="$(openssl x509 -noout -enddate -dateopt iso_8601 -in "${LIVE}/cert.pem" 2>/dev/null)" || return 1
  s="$(date -u -d "${start#notBefore=}" +%s 2>/dev/null)" || return 1
  e="$(date -u -d "${end#notAfter=}" +%s 2>/dev/null)" || return 1
  (( e > s )) || return 1
  openssl x509 -noout -checkend $(( (e - s) / 3 )) -in "${LIVE}/cert.pem" >/dev/null 2>&1 || return 1
  issuer="$(openssl x509 -noout -issuer -in "${LIVE}/cert.pem" 2>/dev/null)" || return 1
  [[ -n "$issuer" ]] && ! grep -qi 'staging' <<<"$issuer"
}

# What CloudFront will check, asked of the listener from the host itself: a
# TLS 1.2 handshake whose chain verifies against the system's trusted roots and
# names the origin. The leaf alone matching the file on disk does not show the
# chain is complete, which CloudFront refuses.
served_verifies() {
  openssl s_client -connect 127.0.0.1:443 -servername "$ORIGIN_HOST" -tls1_2 \
    -verify_hostname "$ORIGIN_HOST" -verify_return_error </dev/null >/dev/null 2>&1
}

mark_certificate() {
  local disk served
  disk="$(disk_fingerprint)"
  served="$(served_fingerprint)"
  echo "---FOOTBAG-FINGERPRINT-DISK--- ${disk}"
  echo "---FOOTBAG-FINGERPRINT-SERVED--- ${served}"
  echo "---FOOTBAG-NOT-AFTER--- $(not_after)"
}

# The challenge role's identity, for everything below that reaches AWS.
use_challenge_role() {
  export AWS_PROFILE="$PROFILE" AWS_CONFIG_FILE="$AWS_CONFIG" AWS_SHARED_CREDENTIALS_FILE="$AWS_CREDENTIALS"
}

# copy_fingerprint <variable>
# The fingerprint the copy holds ("none" until the first copy), read through
# the challenge role. Called directly, never inside $(...), so a failed read
# ends the run with AWS's own message rather than reading as absent.
copy_fingerprint() {
  local out
  if ! out="$(aws ssm get-parameter --name "${COPY_PREFIX}/fingerprint" \
      --query Parameter.Value --output text --region "$AWS_REGION_VAL" 2>&1)"; then
    crr_error "could not read ${COPY_PREFIX}/fingerprint through ${PROFILE}: ${out##*$'\n'}"
    crr_finish
  fi
  printf -v "$1" '%s' "$out"
}

# ── the pieces the issue and the restore share ──────────────────────────────

# A restart keeps a container's port mappings and mounts, so a container
# created before the compose file carried 443 and the certificate directories
# could never serve one. Refused before anything changes: a deploy of the
# current release recreates it.
require_nginx_can_serve() {
  local id ports mounts
  echo "== the running nginx container"
  id="$(nginx_container)"
  if [[ -z "$id" ]]; then
    crr_error "no running nginx container; $1"
    crr_finish
  fi
  ports="$(docker port "$id" 443 2>&1)" || ports=""
  mounts="$(docker inspect --format '{{range .Mounts}}{{.Destination}} {{end}}' "$id" 2>&1)" || mounts=""
  if [[ -z "$ports" || " $mounts " != *" ${LE_MOUNT}/live "* || " $mounts " != *" ${LE_MOUNT}/archive "* ]]; then
    crr_error "the running nginx container does not publish 443 with the certificate directories mounted (ports: '${ports}'; mounts: '${mounts}'); deploy the current release, then re-run; $1"
    crr_finish
  fi
  echo "    publishes 443 with the certificate directories mounted"
}

install_certbot() {
  echo "== certbot and its Route 53 plugin"
  if rpm -q certbot python3-certbot-dns-route53 >/dev/null 2>&1; then
    echo "    already installed"
  else
    crr_run --errors "$DNF_ERRORS" --warnings "$DNF_WARNINGS" "dnf install certbot" -- \
      dnf install -y certbot python3-certbot-dns-route53 || crr_finish
  fi
  if ! systemctl cat certbot-renew.timer >/dev/null 2>&1; then
    crr_error "the certbot package installed no certbot-renew.timer, so nothing would renew the certificate"
    crr_finish
  fi
}

# The profile that reaches the challenge role, written when absent and proved
# by assuming the role. A carried /root/.aws/config already holds it on a
# rebuilt instance whose predecessor issued.
ensure_profile() {
  local recorded caller
  echo "== the ${PROFILE} profile"
  if grep -qs "^\[profile ${PROFILE}\]" "$AWS_CONFIG"; then
    recorded="$(awk -v p="[profile ${PROFILE}]" '$0 == p { s = 1; next } /^\[/ { s = 0 } s && $1 == "role_arn" { print $3 }' "$AWS_CONFIG")"
    if [[ "$recorded" != "$ROLE_ARN" ]]; then
      crr_error "${AWS_CONFIG} already names a different role for ${PROFILE} ('${recorded}', not '${ROLE_ARN}'); correct that stanza, then re-run"
      crr_finish
    fi
    echo "    present"
  else
    {
      printf '\n[profile %s]\n' "$PROFILE"
      printf 'role_arn = %s\n' "$ROLE_ARN"
      printf 'source_profile = %s\n' "$SOURCE_PROFILE"
    } >> "$AWS_CONFIG"
    echo "    written into ${AWS_CONFIG}"
  fi
  use_challenge_role
  if ! caller="$(aws sts get-caller-identity --query Arn --output text 2>&1)" \
       || [[ "$caller" != *":assumed-role/${ROLE_ARN##*/}/"* ]]; then
    crr_error "the host cannot assume ${ROLE_ARN} through ${PROFILE}: ${caller##*$'\n'}"
    crr_finish
  fi
  echo "    assumes ${ROLE_ARN##*/}"
}

# The timer's environment, the reload hook and the copy hook, then the timer.
install_renewal() {
  local dropin hook_src copy_src enabled_state active_state
  echo "== renewal"
  dropin="$tmpdir/footbag-aws-profile.conf"
  cat > "$dropin" <<EOF
[Service]
Environment=AWS_PROFILE=${PROFILE}
Environment=AWS_CONFIG_FILE=${AWS_CONFIG}
Environment=AWS_SHARED_CREDENTIALS_FILE=${AWS_CREDENTIALS}
EOF
  install -d -m 0755 "$DROPIN_DIR"
  install -m 0644 "$dropin" "${DROPIN_DIR}/footbag-aws-profile.conf"

  hook_src="$tmpdir/footbag-nginx-reload"
  cat > "$hook_src" <<'EOF'
#!/usr/bin/env bash
# Installed by scripts/provision-origin-tls.sh. certbot runs it after each
# renewal: nginx re-reads the renewed certificate with no dropped connection,
# and a configuration that fails its own test is never loaded.
set -euo pipefail
id="$(docker ps -q --filter label=com.docker.compose.service=nginx --filter status=running | head -n 1)"
[[ -n "$id" ]] || { echo "footbag-nginx-reload: no running nginx container" >&2; exit 1; }
docker exec "$id" nginx -t
docker exec "$id" nginx -s reload
EOF
  install -d -m 0755 "$HOOK_DIR"
  install -m 0755 "$hook_src" "$HOOK"

  # The copy hook carries this host's paths and names, written in as values,
  # because certbot runs it with nothing but the timer's environment.
  copy_src="$tmpdir/footbag-store-copy"
  {
    echo '#!/usr/bin/env bash'
    echo '# Installed by scripts/provision-origin-tls.sh. certbot runs it after each'
    echo '# renewal, after the reload hook, and the issue mode runs it after the issue:'
    echo '# it writes the lineage to Parameter Store through the challenge role, so a'
    echo '# fresh instance serves this certificate without a new issue. A value is'
    echo '# never put in an argument: each goes in as file:// from a 0600 file that is'
    echo '# shredded on the way out.'
    echo 'set -euo pipefail'
    echo 'umask 077'
    printf 'LE_DIR=%q\n' "$LE_DIR"
    printf 'PREFIX=%q\n' "$COPY_PREFIX"
    printf 'KMS_ALIAS=%q\n' "$KMS_ALIAS"
    printf 'REGION=%q\n' "$AWS_REGION_VAL"
    printf 'export AWS_PROFILE=%q AWS_CONFIG_FILE=%q AWS_SHARED_CREDENTIALS_FILE=%q\n' "$PROFILE" "$AWS_CONFIG" "$AWS_CREDENTIALS"
    cat <<'EOF'
LIVE="${LE_DIR}/live/origin"
fail() { echo "footbag-store-copy: $*" >&2; exit 1; }
work="$(mktemp -d)"
trap 'find "$work" -type f -exec shred -u {} + ; rm -rf "$work"' EXIT

# The certificate it copies is the production authority's, for the lineage
# the renewal configuration describes.
issuer="$(openssl x509 -noout -issuer -in "${LIVE}/cert.pem" 2>&1)" || fail "cannot read ${LIVE}/cert.pem: ${issuer}"
grep -qi staging <<<"$issuer" && fail "${LIVE}/cert.pem is from Let's Encrypt's staging authority; nothing was copied"
fp="$(openssl x509 -noout -fingerprint -sha256 -in "${LIVE}/cert.pem" | sed -n 's/^.*Fingerprint=//p' | tr -d ':')"
[[ -n "$fp" ]] || fail "no fingerprint for ${LIVE}/cert.pem; nothing was copied"
conf="${LE_DIR}/renewal/origin.conf"
[[ -r "$conf" ]] || fail "no renewal configuration at ${conf}; nothing was copied"
account="$(sed -n 's/^account *= *//p' "$conf")"
server="$(sed -n 's/^server *= *//p' "$conf")"
[[ "$account" =~ ^[0-9a-f]{32}$ ]] || fail "the renewal configuration names no account ('${account}'); nothing was copied"
[[ "$server" =~ ^https://([a-z0-9.-]+/directory)$ ]] || fail "the renewal configuration names no ACME directory ('${server}'); nothing was copied"
acct_dir="${LE_DIR}/accounts/${BASH_REMATCH[1]}/${account}"
for f in private_key.json regr.json meta.json; do
  [[ -r "${acct_dir}/${f}" ]] || fail "the account the renewal configuration names has no ${f} in ${acct_dir}; nothing was copied"
done

cat "${LIVE}/fullchain.pem" > "$work/fullchain"
cat "${LIVE}/privkey.pem" > "$work/privkey"
cat "$conf" > "$work/renewal"
for f in private_key.json regr.json meta.json; do
  printf '%s %s\n' "$f" "$(base64 -w0 < "${acct_dir}/${f}")"
done > "$work/account"
printf '%s' "$fp" > "$work/fingerprint"

# Parameter Store refuses a standard value over 4096 bytes and an advanced
# one over 8192; said here by name rather than as AWS's validation error.
for spec in fullchain:8192 privkey:4096 account:4096 renewal:4096; do
  name="${spec%%:*}" limit="${spec##*:}"
  size="$(wc -c < "$work/$name")"
  (( size <= limit )) || fail "the ${name} is ${size} bytes, over its parameter's ${limit}; nothing more was copied"
done

put() {
  local name="$1" type="$2" tier="$3"
  local -a key=()
  [[ "$type" == SecureString ]] && key=(--key-id "$KMS_ALIAS")
  aws ssm put-parameter --name "${PREFIX}/${name}" --value "file://${work}/${name}" \
    --type "$type" --tier "$tier" "${key[@]}" --overwrite --region "$REGION" >/dev/null
}
put fullchain SecureString Advanced
put privkey SecureString Standard
put account SecureString Standard
put renewal String Standard
# Last, so a copy whose fingerprint matches was written whole.
put fingerprint String Standard
got="$(aws ssm get-parameter --name "${PREFIX}/fingerprint" --query Parameter.Value --output text --region "$REGION")"
[[ "$got" == "$fp" ]] || fail "the copy's fingerprint reads '${got}' after writing ${fp}"
echo "footbag-store-copy: Parameter Store holds the certificate ${fp}"
EOF
  } > "$copy_src"
  install -m 0700 "$copy_src" "$COPY_HOOK"

  crr_run --errors "$SYSTEMD_ERRORS" --warnings "$SYSTEMD_WARNINGS" "systemctl daemon-reload" -- \
    systemctl daemon-reload || crr_finish
  crr_run --errors "$SYSTEMD_ERRORS" --warnings "$SYSTEMD_WARNINGS" "enabling certbot-renew.timer" -- \
    systemctl enable --now certbot-renew.timer || crr_finish
  enabled_state="$(timer_state is-enabled)"
  active_state="$(timer_state is-active)"
  if [[ "$enabled_state" != enabled || "$active_state" != active ]]; then
    crr_error "certbot-renew.timer reads ${enabled_state} and ${active_state} after enabling it, not enabled and active"
    crr_finish
  fi
  echo "    certbot-renew.timer enabled and active; reload and copy hooks installed"
}

# The timer's service must carry the profile, or the next renewal runs with no
# AWS identity and fails its challenge. A dry run renews against the staging
# authority under the same environment, spending nothing of the production
# authority's limits. Random sleep is off because certbot adds up to eight
# minutes of it when no terminal is attached, as here.
prove_renewal() {
  local service_env want
  echo "== renewal, proved"
  service_env="$(systemctl show certbot-renew.service -p Environment --value 2>&1)" || service_env=""
  for want in "AWS_PROFILE=${PROFILE}" "AWS_CONFIG_FILE=${AWS_CONFIG}" "AWS_SHARED_CREDENTIALS_FILE=${AWS_CREDENTIALS}"; do
    if [[ " ${service_env} " != *" ${want} "* ]]; then
      crr_error "certbot-renew.service does not carry ${want} (it reads '${service_env}'); the next renewal would run without the challenge role"
      crr_finish
    fi
  done
  crr_run --errors "$CERTBOT_ERRORS" --warnings "$CERTBOT_WARNINGS" "renewal dry run" -- \
    certbot renew --cert-name origin --dry-run --no-random-sleep-on-renew || crr_finish
  echo "    the renewal service carries the profile, and a dry-run renewal succeeded"
}

# nginx serves the certificate on disk, restarted first if it does not: the
# listener is rendered when the container starts, so a first certificate needs
# a restart, where a reload alone would keep serving port 80 only. Then the
# reload hook runs once, so a renewal's reload is proved before one is due.
serve_on_443() {
  local id waited health disk served
  echo "== nginx on 443"
  id="$(nginx_container)"
  if [[ -z "$id" ]]; then
    crr_error "no running nginx container to serve the certificate"
    crr_finish
  fi
  if [[ "$(served_fingerprint)" != "$(disk_fingerprint)" ]]; then
    echo "    restarting nginx so it renders its 443 listener"
    crr_run --errors 'Error' --warnings '' "restarting nginx" -- docker restart "$id" || crr_finish
    waited=0
    health=""
    until [[ "$health" == healthy ]]; do
      health="$(docker inspect --format '{{.State.Health.Status}}' "$id" 2>&1)" || health="unreadable: ${health##*$'\n'}"
      [[ "$health" == healthy ]] && break
      if (( waited >= HEALTH_WAIT )); then
        crr_error "nginx did not report healthy within ${HEALTH_WAIT} seconds of the restart (last read: ${health})"
        crr_finish
      fi
      sleep 2
      waited=$(( waited + 2 ))
    done
  fi
  crr_run --errors 'emerg|failed|[Ee]rror' --warnings '\[warn\]' "the renewal reload hook" -- "$HOOK" || crr_finish

  disk="$(disk_fingerprint)"
  served="$(served_fingerprint)"
  if [[ -z "$disk" || "$served" != "$disk" ]]; then
    crr_error "nginx serves '${served:-nothing}' on 443, not the certificate on disk ('${disk:-none}')"
  elif ! served_verifies; then
    crr_error "nginx serves the certificate on disk, but a TLS 1.2 handshake naming ${ORIGIN_HOST} does not verify against the trusted roots: the chain is incomplete or the name does not match, and CloudFront would refuse it"
  fi
}

# The copy holds the certificate on disk, read back through the role.
prove_copy() {
  local copied disk
  copy_fingerprint copied
  disk="$(disk_fingerprint)"
  echo "---FOOTBAG-FINGERPRINT-COPY--- ${copied}"
  if [[ -z "$disk" || "$copied" != "$disk" ]]; then
    crr_error "the Parameter Store copy holds '${copied}', not the certificate on disk ('${disk:-none}'), so a fresh instance would not serve this certificate"
  else
    echo "    the Parameter Store copy holds the certificate on disk"
  fi
}

if [[ "$MODE" == status ]]; then
  echo "== certbot"
  if rpm -q certbot python3-certbot-dns-route53 >/dev/null 2>&1; then
    rpm -q certbot python3-certbot-dns-route53
  else
    # What an issue would install, read from the host's own locked release.
    # A repository that offers neither is the run's error: the issue mode
    # could not install certbot.
    echo "    not installed; the host's repositories offer:"
    if offered="$(dnf -q repoquery --available --qf '%{name} %{version}' certbot python3-certbot-dns-route53 2>&1)"; then
      if grep -q '^certbot ' <<<"$offered" && grep -q '^python3-certbot-dns-route53 ' <<<"$offered"; then
        sed 's/^/      /' <<<"$offered"
        echo "---FOOTBAG-CERTBOT-OFFERED--- $(grep '^certbot ' <<<"$offered" | head -n 1 | cut -d' ' -f2)"
      else
        crr_error "the host's repositories do not offer both certbot and python3-certbot-dns-route53 (they offer: '${offered//$'\n'/; }')"
      fi
    else
      crr_error "could not ask dnf what the host's repositories offer: ${offered##*$'\n'}"
    fi
  fi
  if [[ -z "$ORIGIN_HOST" ]]; then
    echo "== no origin name yet: the record and its role come with enable_origin_record"
    crr_finish
  fi
  echo "== the certificate for ${ORIGIN_HOST}"
  if [[ -r "${LIVE}/cert.pem" ]]; then
    echo "    expires $(not_after); $(certificate_holds && echo 'holds' || echo 'does not hold: wrong name, under a third of its lifetime left, or from the staging authority')"
  else
    echo "    none on this host"
  fi
  echo "== renewal"
  echo "    certbot-renew.timer: $(timer_state is-enabled), $(timer_state is-active)"
  echo "    reload hook: $([[ -x "$HOOK" ]] && echo installed || echo absent)"
  echo "    copy hook: $([[ -x "$COPY_HOOK" ]] && echo installed || echo absent)"
  echo "== what nginx serves on 443"
  served="$(served_fingerprint)"
  echo "    ${served:-nothing: no listener on 443}"
  mark_certificate
  crr_finish
fi

# ── a forced renewal ────────────────────────────────────────────────────────
# certbot renews now, under the challenge role as the timer does, and runs the
# deploy hooks that reload nginx and refresh the copy. What nginx served before
# and after is marked for the wrapper, which proves it changed; here the new
# certificate must hold, be the one served, verify as CloudFront checks it, and
# be the one the copy holds.
if [[ "$MODE" == renew ]]; then
  echo "== forced renewal of ${ORIGIN_HOST}"
  if ! certificate_holds; then
    crr_error "no certificate for ${ORIGIN_HOST} holds on this host, so there is nothing to renew; issue it with the issue mode, which rehearses first"
    crr_finish
  fi
  if [[ ! -x "$HOOK" || ! -x "$COPY_HOOK" ]]; then
    crr_error "the reload hook ${HOOK} or the copy hook ${COPY_HOOK} is not installed, so a renewal would leave nginx serving the old certificate or the copy stale; run the issue mode, which installs both"
    crr_finish
  fi
  before="$(served_fingerprint)"
  if [[ -z "$before" || "$before" != "$(disk_fingerprint)" ]]; then
    crr_error "before the renewal nginx serves '${before:-nothing}' on 443, not the certificate on disk; run the issue mode first"
    crr_finish
  fi
  echo "---FOOTBAG-FINGERPRINT-BEFORE--- ${before}"
  use_challenge_role
  if ! caller="$(aws sts get-caller-identity --query Arn --output text 2>&1)" \
       || [[ "$caller" != *":assumed-role/${ROLE_ARN##*/}/"* ]]; then
    crr_error "the host cannot assume ${ROLE_ARN} through ${PROFILE}: ${caller##*$'\n'}"
    crr_finish
  fi
  crr_run --errors "$CERTBOT_ERRORS" --warnings "$CERTBOT_WARNINGS" "forced renewal" -- \
    certbot renew --cert-name origin --force-renewal --no-random-sleep-on-renew || crr_finish
  disk="$(disk_fingerprint)"
  served="$(served_fingerprint)"
  if ! certificate_holds; then
    crr_error "certbot reported a renewal, but the certificate in ${LIVE} does not name ${ORIGIN_HOST} with a third of its lifetime left from the production authority"
  elif [[ -z "$disk" || "$served" != "$disk" ]]; then
    crr_error "nginx serves '${served:-nothing}' on 443, not the certificate on disk ('${disk:-none}'): the deploy hook did not reload it"
  elif ! served_verifies; then
    crr_error "nginx serves the renewed certificate, but a TLS 1.2 handshake naming ${ORIGIN_HOST} does not verify against the trusted roots, and CloudFront would refuse it"
  fi
  prove_copy
  mark_certificate
  crr_finish
fi

# ── the restore of a fresh instance ─────────────────────────────────────────
if [[ "$MODE" == restore ]]; then
  echo "== the origin certificate for ${ORIGIN_HOST}, from its Parameter Store copy"
  require_nginx_can_serve "nothing was restored"
  install_certbot
  ensure_profile
  copy_fingerprint copied
  echo "---FOOTBAG-FINGERPRINT-COPY--- ${copied}"
  if [[ "$copied" == none ]]; then
    crr_error "the Parameter Store copy is still its placeholder: no origin certificate has been issued yet, so there is nothing to restore; nothing was restored"
    crr_finish
  fi
  disk="$(disk_fingerprint)"
  if [[ -n "$disk" && "$disk" == "$copied" ]]; then
    # The copy's own certificate, whatever its age: one near expiry is the
    # renewal timer's to replace, which the dry run below proves it can.
    echo "    this host already holds the copied certificate; nothing is restored"
    certificate_holds || echo "    it has under a third of its lifetime left; certbot-renew.timer renews it"
    echo "---FOOTBAG-RESTORED--- existing"
  else
    echo "== reading the copy"
    for part in fullchain privkey account; do
      if ! err="$(aws ssm get-parameter --name "${COPY_PREFIX}/${part}" --with-decryption \
          --query Parameter.Value --output text --region "$AWS_REGION_VAL" 2>&1 >"$tmpdir/${part}")"; then
        crr_error "could not read ${COPY_PREFIX}/${part} through ${PROFILE}: ${err##*$'\n'}; nothing was restored"
        crr_finish
      fi
    done
    if ! err="$(aws ssm get-parameter --name "${COPY_PREFIX}/renewal" \
        --query Parameter.Value --output text --region "$AWS_REGION_VAL" 2>&1 >"$tmpdir/renewal")"; then
      crr_error "could not read ${COPY_PREFIX}/renewal through ${PROFILE}: ${err##*$'\n'}; nothing was restored"
      crr_finish
    fi
    # The text output ends each value with a newline of its own; dropped, so
    # each file is restored byte for byte and does not grow on every rebuild.
    for part in fullchain privkey account renewal; do
      if [[ -s "$tmpdir/${part}" && -z "$(tail -c 1 "$tmpdir/${part}")" ]]; then
        truncate -s -1 "$tmpdir/${part}"
      fi
    done

    # certbot's layout: the leaf and the chain split out of the full chain,
    # version 1 of each in the archive, the live names linked to them.
    awk -v cert="$tmpdir/cert" -v chain="$tmpdir/chain" '
      /-----BEGIN CERTIFICATE-----/ { n++ }
      n == 1 { print > cert }
      n > 1 { print > chain }
    ' "$tmpdir/fullchain"
    if [[ ! -s "$tmpdir/cert" || ! -s "$tmpdir/chain" ]]; then
      crr_error "the copy's full chain does not hold a certificate and its chain; nothing was restored"
      crr_finish
    fi
    if [[ "$(fingerprint < "$tmpdir/cert")" != "$copied" ]]; then
      crr_error "the copy's full chain holds '$(fingerprint < "$tmpdir/cert")', not the copy's fingerprint ${copied}: a copy written part way; nothing was restored"
      crr_finish
    fi
    cert_key="$(openssl x509 -noout -pubkey -in "$tmpdir/cert" 2>&1)" || cert_key="unreadable"
    priv_key="$(openssl pkey -pubout -in "$tmpdir/privkey" 2>&1)" || priv_key="unreadable: the key"
    if [[ "$cert_key" != "$priv_key" ]]; then
      crr_error "the copy's private key is not the key of its certificate; nothing was restored"
      crr_finish
    fi
    account="$(sed -n 's/^account *= *//p' "$tmpdir/renewal")"
    server="$(sed -n 's/^server *= *//p' "$tmpdir/renewal")"
    if [[ ! "$account" =~ ^[0-9a-f]{32}$ || ! "$server" =~ ^https://([a-z0-9.-]+/directory)$ ]]; then
      crr_error "the copy's renewal configuration names no account or ACME directory ('${account}', '${server}'); nothing was restored"
      crr_finish
    fi
    acct_dir="${LE_DIR}/accounts/${BASH_REMATCH[1]}/${account}"
    for f in private_key.json regr.json meta.json; do
      line="$(grep -m1 "^${f} " "$tmpdir/account" || [[ $? == 1 ]])"
      if [[ -z "$line" ]] || ! base64 -d <<<"${line#* }" > "$tmpdir/acct-${f}" 2>/dev/null || [[ ! -s "$tmpdir/acct-${f}" ]]; then
        crr_error "the copy's account holds no readable ${f}; nothing was restored"
        crr_finish
      fi
    done

    # A lineage already here that is not the copy's. A host restored from a
    # snapshot taken before a renewal holds the same name's older certificate,
    # and the copy is the renewal that followed it: that one is moved aside,
    # kept whole, and the copy restored. Any other lineage, a newer one (a
    # renewal whose copy failed), another name's or one that cannot be read, is
    # never overwritten.
    if [[ -e "$LIVE" || -e "${LE_DIR}/archive/origin" || -e "${LE_DIR}/renewal/origin.conf" ]]; then
      disk_end="$(cert_end_epoch "${LIVE}/cert.pem")"
      copy_end="$(cert_end_epoch "$tmpdir/cert")"
      if [[ -n "$disk" && -n "$disk_end" && -n "$copy_end" ]] && (( disk_end < copy_end )) \
          && cert_names_host "${LIVE}/cert.pem" && cert_names_host "$tmpdir/cert"; then
        aside="${LE_DIR}/superseded/origin-$(date -u +%Y%m%dT%H%M%SZ)"
        install -d -m 0700 "${LE_DIR}/superseded" "$aside"
        for p in "$LIVE" "${LE_DIR}/archive/origin" "${LE_DIR}/renewal/origin.conf"; do
          [[ -e "$p" || -L "$p" ]] && mv "$p" "${aside}/"
        done
        echo "    this host held an older certificate for ${ORIGIN_HOST} (${disk}, expiring $(date -u -d "@${disk_end}" +%Y-%m-%dT%H:%M:%SZ)) than the copy (${copied}, expiring $(date -u -d "@${copy_end}" +%Y-%m-%dT%H:%M:%SZ)); it is kept in ${aside} and the copy restored"
      else
        # Production's host password is typed, never redirected from a file.
        redir="< <credential file> "
        [[ "$FOOTBAG_ENV_VAL" == "production" ]] && redir=""
        crr_error "this host holds an origin certificate lineage ('${disk:-unreadable}') that is not the copy's (${copied}) and not an older certificate for ${ORIGIN_HOST}; restoring would replace it, so nothing was restored. Read it with: ${redir}bash scripts/provision-origin-tls.sh --target ${FOOTBAG_ENV_VAL} --status"
        crr_finish
      fi
    fi

    echo "== rebuilding ${LE_DIR} for origin"
    install -d -m 0755 "$LE_DIR" "${LE_DIR}/renewal"
    install -d -m 0700 "${LE_DIR}/archive" "${LE_DIR}/live" "${LE_DIR}/accounts"
    install -d -m 0755 "${LE_DIR}/archive/origin" "$LIVE"
    install -d -m 0700 "$acct_dir"
    install -m 0644 "$tmpdir/cert" "${LE_DIR}/archive/origin/cert1.pem"
    install -m 0644 "$tmpdir/chain" "${LE_DIR}/archive/origin/chain1.pem"
    install -m 0644 "$tmpdir/fullchain" "${LE_DIR}/archive/origin/fullchain1.pem"
    install -m 0600 "$tmpdir/privkey" "${LE_DIR}/archive/origin/privkey1.pem"
    for f in cert chain fullchain privkey; do
      ln -sfn "../../archive/origin/${f}1.pem" "${LIVE}/${f}.pem"
    done
    install -m 0644 "$tmpdir/renewal" "${LE_DIR}/renewal/origin.conf"
    install -m 0400 "$tmpdir/acct-private_key.json" "${acct_dir}/private_key.json"
    install -m 0644 "$tmpdir/acct-regr.json" "${acct_dir}/regr.json"
    install -m 0644 "$tmpdir/acct-meta.json" "${acct_dir}/meta.json"
    if ! certificate_holds; then
      crr_error "the restored certificate in ${LIVE} does not name ${ORIGIN_HOST} with a third of its lifetime left from the production authority; the next renewal must replace it"
    fi
    echo "    restored the certificate ${copied}, its renewal configuration and its account"
    echo "---FOOTBAG-RESTORED--- new"
  fi
  install_renewal
  prove_renewal
  serve_on_443
  mark_certificate
  crr_finish
fi

[[ "$MODE" == issue ]] || { crr_error "unknown mode '${MODE}'"; crr_finish; }

require_nginx_can_serve "nothing was issued"
# The wrapper's count of the certificates issued for the name in the last seven
# days, empty when it could not be read. Judged before anything is installed,
# and only when one would really be issued.
if [[ -n "${CERTS_THIS_WEEK:-}" ]] && (( CERTS_THIS_WEEK >= 5 )) && ! certificate_holds; then
  crr_error "Let's Encrypt has issued ${CERTS_THIS_WEEK} certificates for ${ORIGIN_HOST} in the last 7 days, which is its limit; nothing was changed. Run this again after ${CERTS_FREE_AT:-}."
  crr_finish
fi
install_certbot
ensure_profile
install_renewal

# ── the certificate ─────────────────────────────────────────────────────────
issue_flags=(--dns-route53 -d "$ORIGIN_HOST" --non-interactive --agree-tos
  --register-unsafely-without-email --key-type rsa --rsa-key-size 2048)
if certificate_holds; then
  echo "== the certificate for ${ORIGIN_HOST} holds; nothing is issued"
  echo "---FOOTBAG-ISSUED--- existing"
else
  echo "== rehearsal against Let's Encrypt's staging authority"
  crr_run --errors "$CERTBOT_ERRORS" --warnings "$CERTBOT_WARNINGS" "rehearsal issue" -- \
    certbot certonly --test-cert --cert-name origin-rehearsal --no-directory-hooks "${issue_flags[@]}" \
    || crr_finish
  crr_run --errors "$CERTBOT_ERRORS" --warnings "$CERTBOT_WARNINGS" "removing the rehearsal certificate" -- \
    certbot delete --cert-name origin-rehearsal --non-interactive || crr_finish
  echo "== the certificate, from Let's Encrypt's production authority"
  # A lineage that exists but does not hold (the wrong name, near expiry) is
  # replaced in place, so the listener's paths never change.
  replace=()
  [[ -d "$LIVE" ]] && replace=(--force-renewal)
  crr_run --errors "$CERTBOT_ERRORS" --warnings "$CERTBOT_WARNINGS" "issue" -- \
    certbot certonly --cert-name origin "${replace[@]}" "${issue_flags[@]}" || crr_finish
  if ! certificate_holds; then
    crr_error "certbot reported success, but the certificate in ${LIVE} does not name ${ORIGIN_HOST} with a third of its lifetime left from the production authority"
    crr_finish
  fi
  echo "---FOOTBAG-ISSUED--- new"
fi

prove_renewal
serve_on_443

# ── the copy a fresh instance restores from ─────────────────────────────────
# Written here as well as by the hook after each renewal, so the first copy
# never depends on certbot running its hooks directory on a first issue; a
# re-run on a holding certificate writes the same values again.
echo "== the Parameter Store copy"
crr_run --errors 'footbag-store-copy:.*(cannot|no |not |over|refuse|staging|reads)|An error occurred' --warnings '' \
  "writing the copy" -- "$COPY_HOOK" || crr_finish
prove_copy
mark_certificate
crr_finish
