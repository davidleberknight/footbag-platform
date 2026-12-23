#!/usr/bin/env bash
# check_terraform_offline.sh
#
# Checks the Terraform trees without reaching AWS: formatting, then init and
# validate for the staging, production, shared and identity trees.
#
# Why this exists. A bare `terraform` command asks for approval every time,
# because most of its subcommands reach the account or the remote state, and
# formatting and validation do not. This script holds only the offline ones, and
# breaks every AWS credential source for itself before anything else runs, so it
# can run without asking. The full test runner's terraform gate is this script,
# so a change is judged the same way in both places.
#
# What it refuses to do. It never plans, applies, imports or reads state, takes
# no arguments, writes no lock file, and never touches an operator's own
# .terraform. The format check reads only the files git would commit, so an
# ignored private values file is never opened by it.
#
# "Offline" means cut off from AWS. Where a tree has no provider copy on disk,
# init downloads providers from the Terraform registry into the shared cache.
#
# Usage:
#   bash scripts/ci/check_terraform_offline.sh
#
# Exit status: 0 every check passed; 1 a check failed; 2 an argument was given;
# 77 terraform is not installed, so nothing was checked.
set -euo pipefail
source "$(dirname "$0")/../lib/aws-isolation.sh"
aws_isolate_self "$@"

if (( $# > 0 )); then
  echo "check_terraform_offline.sh: takes no arguments, got '$1'" >&2
  exit 2
fi

cd "$(dirname "$0")/../.."

# Ahead of the closing report: the test runner shows a skipped gate's last line
# as its reason, so this message has to be that line.
if ! command -v terraform >/dev/null 2>&1; then
  echo "  terraform CLI absent — skipping (CI's terraform job covers it)."
  exit 77
fi

source scripts/lib/closing-report.sh

SCRATCH="$(mktemp -d)"
cr_cleanup rm -rf "$SCRATCH"

# Every check runs and every failure is named, so one run reports them all.
FAILED=()

# step <tree> <subcommand> [args...]
# Runs one terraform step inside one tree with its output kept. A failing step's
# output is shown, and so is a passing step's when it carries a warning, which is
# then listed in the closing report.
step() {
  local tree="$1" log="$SCRATCH/step.log" rc=0 line
  shift
  (cd "terraform/$tree" && terraform "$@") >"$log" 2>&1 || rc=$?
  if (( rc != 0 )); then
    cat "$log" >&2
    return "$rc"
  fi
  if grep -q 'Warning: ' "$log"; then cat "$log" >&2; fi
  while IFS= read -r line; do
    cr_warn "terraform ${1} in ${tree}: ${line}"
  done < <(grep -oE 'Warning: .*' "$log" || [[ $? == 1 ]])
}

# Format-check the files git would commit, tracked or new and not ignored,
# because that is the set CI's clean checkout holds. A recursive check also reads
# a workstation's ignored terraform.tfvars and fails on a file the push never
# carries. A tracked file deleted from disk is dropped, since fmt fails on a path
# that does not exist.
LISTED=()
FMT_FILES=()
git -C terraform ls-files -z --cached --others --exclude-standard --deduplicate \
  -- '*.tf' '*.tfvars' '*.tftest.hcl' > "$SCRATCH/listed"
mapfile -d '' -t LISTED < "$SCRATCH/listed"
for f in ${LISTED[@]+"${LISTED[@]}"}; do
  if [[ -f "terraform/$f" ]]; then FMT_FILES+=("$f"); fi
done
if (( ${#FMT_FILES[@]} == 0 )); then
  echo "  terraform: git lists no .tf or .tfvars file under terraform/" >&2
  FAILED+=("fmt -check")
elif (cd terraform && terraform fmt -check "${FMT_FILES[@]}"); then
  cr_proved "${#FMT_FILES[@]} Terraform files are formatted"
else
  FAILED+=("fmt -check")
fi

# Terraform's own provider cache, in the conventional place under the home
# directory: providers are hundreds of megabytes per tree, and the data directory
# below is thrown away after every run, so without a cache that outlives it every
# run downloads them all again. Outside the repository, so it is never tracked.
export TF_PLUGIN_CACHE_DIR="${TF_PLUGIN_CACHE_DIR:-${HOME}/.terraform.d/plugin-cache}"
mkdir -p "$TF_PLUGIN_CACHE_DIR"

for d in staging production shared identity; do
  # `-backend=false` disables configuring a backend, not using one: terraform's
  # own help says it uses "what was previously initialized instead". An
  # operator's `terraform init` leaves a .terraform holding the S3 state backend,
  # which this init would load, and call STS. A private TF_DATA_DIR leaves no
  # previous initialization to reuse, and leaves the operator's own .terraform
  # untouched.
  export TF_DATA_DIR="$SCRATCH/data-$d"
  # The providers already on disk are reused where there are any. The lock file
  # is read-only, so a check never rewrites a tracked file.
  init_args=(init -backend=false -input=false -lockfile=readonly -no-color)
  if [[ -d "terraform/$d/.terraform/providers" ]]; then
    init_args+=(-plugin-dir=.terraform/providers)
  fi
  if step "$d" "${init_args[@]}" && step "$d" validate -no-color; then
    echo "terraform: ${d} initialised and validated"
    cr_proved "terraform/${d} initialises and validates"
  else
    FAILED+=("$d")
  fi
done

if (( ${#FAILED[@]} > 0 )); then
  cr_error "terraform failed: ${FAILED[*]}; the output above says why"
fi
cr_unproved "that a plan against the real account would succeed: nothing here reaches AWS or reads state"
cr_finish
