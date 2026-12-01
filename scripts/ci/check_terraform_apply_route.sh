#!/usr/bin/env bash
# Terraform apply route gate. The design rules that every change reaches AWS
# through a reviewed, tested and audited script, Terraform through
# scripts/terraform-apply.sh, or, for a change with its own exact-change gate,
# through that change's own script, which plans to a saved file shredded on
# exit, applies only that plan, and refuses one that deletes or replaces the web
# instance. The wrapper is where the instance-delete refusal, the DNS check, the
# production-live marker check and the typed APPLY live, so a script that runs
# `terraform apply` itself skips all of them unless it carries its own.
#
# What fails: a line under scripts/ that runs terraform apply (the terraform
# binary, or a variable standing for it, with or without -chdir) in any script
# but the wrapper and the allowlist below. Comments and printed text (echo,
# printf, the closing-report helpers) are not runs and are not read.
#
# The allowlist names each script with its reason. Adding one is a design
# change: it needs the exact-change gate, the saved plan shredded on a trap and,
# where the tree holds the web instance, scripts/lib/terraform-instance-guard.sh.
#
# Test seam: TERRAFORM_APPLY_ROUTE_ROOT scans another tree's scripts/ (CI only).

set -euo pipefail

ROOT="${TERRAFORM_APPLY_ROUTE_ROOT:-$(git rev-parse --show-toplevel)}"
if [[ -n "${TERRAFORM_APPLY_ROUTE_ROOT:-}" ]]; then
  echo "SYNTHETIC: scanning ${ROOT}/scripts, not this checkout." >&2
fi
cd "$ROOT"

# script path <TAB> why it may apply a saved plan of its own
ALLOWED=(
  "scripts/terraform-apply.sh	the wrapper itself"
  "scripts/bootstrap-shared-state.sh	creates the remote-state backend before any wrapper run can reach it; the design allows this one-time bootstrap"
  "scripts/apply-account-baseline.sh	applies the shared tree behind its own exact-change gate on the account controls"
  "scripts/mail-domain-cutover.sh	applies the production mail records behind its own exact-change gate"
  "scripts/ses-sender-cutover.sh	retires the interim sender behind its own exact-change gate"
  "scripts/apply-bucket-tls-baseline.sh	applies the bucket TLS baseline behind its session-secret gate and the shared instance-delete refusal"
)

is_allowed() {
  local entry
  for entry in "${ALLOWED[@]}"; do
    [[ "${entry%%	*}" == "$1" ]] && return 0
  done
  return 1
}

files="$(find scripts -type f -name '*.sh' 2>/dev/null | sort)" || files=""
if [[ -z "$files" ]]; then
  echo "FAIL: no shell scripts found under ${ROOT}/scripts, so nothing was checked." >&2
  exit 1
fi

# A run of terraform apply: the binary or a variable holding it in command
# position (a line's start, after ; & | ( or $(, or after if, then, do, ! and
# the like), optional -chdir, then the apply subcommand as a word. Text that
# merely mentions an apply inside a quoted message is not in command position.
CMD_POS='(^[[:space:]]*|[;&|(][[:space:]]*|\$\([[:space:]]*)((if|elif|while|until|then|do|time|!)[[:space:]]+)*'
RUN_RE="${CMD_POS}"'(terraform|"?\$\{?[A-Z_]*(TF|TERRAFORM)[A-Z_]*\}?"?)([[:space:]]+-chdir[= ][^[:space:]]+)?[[:space:]]+apply([[:space:];&|)]|$|")'
# Lines that print or record text rather than run anything.
TEXT_RE='^[[:space:]]*(#|echo([[:space:]]|$)|printf([[:space:]]|$)|cr_[a-z_]+([[:space:]]|$)|crr_[a-z_]+([[:space:]]|$)|say([[:space:]]|$)|next_cmd([[:space:]]|$))'

violations=0
scanned=0
while IFS= read -r f; do
  scanned=$((scanned + 1))
  is_allowed "$f" && continue
  # Quoted text holding a space is a message, never a command word, so it is
  # blanked before the match ("$TF_BIN" holds none and is kept). Every line is
  # printed, so grep's line numbers are the file's.
  hits="$(awk -v sq="'" -v dq='"' '{
      out = ""; q = ""; seg = ""
      n = length($0)
      for (i = 1; i <= n; i++) {
        c = substr($0, i, 1)
        if (q == "") {
          if (c == sq || c == dq) { q = c; seg = c } else { out = out c }
        } else {
          seg = seg c
          if (c == q) {
            # A quoted segment holding a space is a message; one without is a
            # word such as "$TF_BIN" and stays.
            if (seg ~ /[[:space:]]/) { out = out q q } else { out = out seg }
            q = ""; seg = ""
          }
        }
      }
      print out seg
    }' "$f" | grep -nE "$RUN_RE" | grep -vE "^[0-9]+:${TEXT_RE#^}" || [[ $? == 1 ]])"
  [[ -z "$hits" ]] && continue
  while IFS= read -r hit; do
    echo "FAIL: ${f}:${hit%%:*} runs terraform apply directly: ${hit#*:}" >&2
    violations=$((violations + 1))
  done <<< "$hits"
done <<< "$files"

if (( violations )); then
  echo "" >&2
  echo "Apply through scripts/terraform-apply.sh --target <env> instead, as a direct" >&2
  echo "child (it needs the terminal). A change with its own exact-change gate goes" >&2
  echo "on this gate's allowlist with its reason, using the shared instance-delete" >&2
  echo "refusal in scripts/lib/terraform-instance-guard.sh." >&2
  exit 1
fi
echo "OK: ${scanned} scripts scanned; terraform apply runs only in the wrapper and the $(( ${#ALLOWED[@]} - 1 )) allowlisted scripts."
