#!/usr/bin/env bash
# setup-dev-workstation.sh
#
# Installs everything a developer workstation needs to run this repository and
# its full local test run, at the versions the push gate pins, and nothing it
# already has. Run it on a fresh Ubuntu (or WSL Ubuntu) after cloning; run it
# again any time, and it reports that there is nothing to do.
#
# WHY THIS EXISTS.
#
# A list of commands copied by hand, with versions that nothing checks, gives a
# machine that cannot reach a green full run: no secret scanner, a Terraform
# newer than the one CI formats with, no interpreter of the pinned Python
# version, and browsers without their system libraries. Each of those surfaces
# as a skipped or failed gate an hour into a run. A setup step that lives in a
# document is a step somebody skips, so it lives here instead.
#
# WHAT IT DOES, IN ORDER, EACH ONLY WHEN NEEDED.
#
#   0. The system python3 back on Ubuntu's own interpreter when it has been
#      pointed elsewhere: apt's own tools are built for that one only, and a
#      python3 they cannot load breaks every apt update. The project never uses
#      the system python3 for its work; it names the pinned interpreter.
#   0a. The package changes an earlier dpkg run left half done, finished with
#      dpkg --configure -a: apt refuses every install until they are, and an
#      unattended upgrade cut off by a shutdown leaves exactly that.
#   1. The apt baseline: build tools and the rest (sqlite3, jq, age and ffmpeg
#      are installed at their pins, never from apt).
#   1a. Docker's engine at the workstation pin, where Docker's own apt package
#      (docker-ce) is installed at another version: docker-ce and docker-ce-cli
#      at the pinned version built for this Ubuntu release, a downgrade
#      included, then held there, because an ordinary apt upgrade otherwise
#      moves the engine off the pin and run_dev.sh and the test runner refuse
#      it. Running containers stop while the engine restarts.
#   2. Python at exactly the version in .python-version: a pinned standalone
#      CPython build, checksum-verified, under ~/.local.
#   3. Node at exactly the version in .nvmrc, through a pinned nvm whose
#      installer is checksum-verified.
#   4. gitleaks at the push gate's version, unless docker can supply it.
#   5. Terraform at the push gate's version.
#   5a. jq, age, sqlite3 and ffmpeg, each at its pin: jq and age downloaded and
#      checksum-verified, sqlite3 and ffmpeg built through docker.
#   6. npm dependencies from the lockfile, unless node_modules already holds
#      every package the lockfile pins at its pinned version.
#   7. Playwright's Chromium with its system libraries.
#   8. The two Python environments, each through its own builder.
#   9. The repository's git hooks.
#   10. With --aws only: the AWS CLI v2, which only the administrators and
#       dev-and-testers use.
#   11. With --account only: the named key pair a dev-and-tester is onboarded
#       with, at ~/.ssh/id_ed25519_<account>, where the acceptance looks for it,
#       made with no passphrase.
#   12. The link footbag_dev_tester_repo to the private dev-tester repository's
#       clone, beside this checkout as ../footbag-dev-tester, cloning it over SSH
#       first when GitHub admits this machine to it. The owner is taken from this
#       checkout's own origin. Without access it says so and carries on: plain
#       contributors are not invited to that repository.
#   Then it checks every tool again and exits non-zero if anything is missing.
#   With --account it ends by printing what the holder who onboards them needs:
#   the public key, its fingerprint, and the address this machine connects from.
#
# WHAT IT REFUSES TO DO.
#
#   - Install a download it cannot verify. Every archive is compared with the
#     checksum pinned below, and a mismatch stops the run before anything from
#     it is unpacked.
#   - Install a version other than the one the push gate pins. The pins below
#     are checked against .nvmrc, .python-version and the CI workflow first, so a
#     bumped pin without a bumped download is refused rather than installed wrong.
#   - Install Docker where Docker's own apt package is not already installed.
#     On WSL it is a desktop application with a group change and a restart, and
#     an absent engine or the distribution's docker.io needs Docker's repository
#     set up first; each is reported, with the page that installs it. So is a
#     pinned build Docker's repository does not offer for this release.
#   - Touch anything without showing the plan and taking a typed APPLY.
#   - Replace a named key pair it was not told to replace by fingerprint. A pair
#     already at the path is the one an onboarding may have been sealed to, so a
#     re-run keeps it; and once replaced, a re-run finds a different fingerprint
#     there and keeps the new one.
#   - Set aside, or create, only one half of a pair.
#   - Replace anything at footbag_dev_tester_repo that is not a link, or move a
#     link that already resolves to a directory.
#
# Usage:
#   bash scripts/setup-dev-workstation.sh
#   bash scripts/setup-dev-workstation.sh --check
#   bash scripts/setup-dev-workstation.sh --aws --account <first_last>
#   bash scripts/setup-dev-workstation.sh --aws --account <first_last> \
#     --replace-key <SHA256 fingerprint of the pair to retire>
#   bash scripts/setup-dev-workstation.sh --aws --account <first_last> \
#     --replace-key retired [--profile <first_last>]
#
# Flags:
#   --check     Report what would be installed and exit: 0 when nothing is
#               needed, 1 otherwise. Changes nothing and takes no confirmation.
#   --aws       Also install the AWS CLI v2 at the pinned version, verified
#               against its pinned checksum. For the administrators and
#               dev-and-testers.
#   --account <first_last>
#               With --aws: make sure this dev-and-tester's named key pair
#               exists, creating it if not, and end by printing what to post for
#               the holder who onboards them.
#   --replace-key <SHA256:...|retired>
#               With --account: when the pair at the path has this fingerprint,
#               move both halves aside to ~/.ssh/retired_<account>_<time> and
#               create a fresh pair. For re-onboarding after an offboard, which
#               refuses the retired key. The word "retired" instead of a
#               fingerprint sets aside the pair at the path only when it is the
#               one an onboarding was accepted with (the marker the acceptance
#               leaves beside it says so), or, where there is no marker, when
#               --profile names that account's AWS profile and AWS refuses its
#               key as invalid, which is what an offboarded identity's key is
#   --profile <account>
#               With --replace-key retired and no acceptance marker: the AWS
#               profile whose key must be proved dead before its pair is set aside
#   --yes       Accept the typed confirmation in advance.
#
# Test seam (CI only): SETUP_DEV_AWS_BIN replaces the aws CLI used for the
# dead-identity proof, and SETUP_DEV_GIT the git that reaches GitHub for the
# dev-tester clone; SETUP_DEV_APT_CACHE, SETUP_DEV_APT_MARK and
# SETUP_DEV_OS_RELEASE replace what the Docker engine step reads and holds
# with; SETUP_DEV_DPKG and SETUP_DEV_DPKG_UPDATES replace the dpkg that
# finishes an interrupted run and the directory that shows one. A run using
# any of them says so.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
# shellcheck source=lib/closing-report.sh
source "${REPO_ROOT}/scripts/lib/closing-report.sh"

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${REPO_ROOT}/scripts/${BASH_SOURCE[0]##*/}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

# shellcheck source=lib/host-env-remote.sh
source "${REPO_ROOT}/scripts/lib/host-env-remote.sh"
# shellcheck source=lib/tool-report.sh
source "${REPO_ROOT}/scripts/lib/tool-report.sh"
# shellcheck source=lib/seeder-env.sh
source "${REPO_ROOT}/scripts/lib/seeder-env.sh"
# shellcheck source=lib/npm-deps.sh
source "${REPO_ROOT}/scripts/lib/npm-deps.sh"

CHECK_ONLY=0
WITH_AWS=0
ACCOUNT=""
REPLACE_KEY=""
DEAD_PROFILE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) CHECK_ONLY=1; shift ;;
    --aws) WITH_AWS=1; shift ;;
    --account) ACCOUNT="${2:-}"; shift 2 || { cr_error "--account requires an argument"; exit 2; } ;;
    --replace-key) REPLACE_KEY="${2:-}"; shift 2 || { cr_error "--replace-key requires an argument"; exit 2; } ;;
    --profile) DEAD_PROFILE="${2:-}"; shift 2 || { cr_error "--profile requires an argument"; exit 2; } ;;
    --yes) ASSUME_YES="yes"; shift ;;
    -h|--help) usage 0 ;;
    *) cr_error "unknown argument '$1'"; usage 2 >&2 ;;
  esac
done

# The same shape the onboarding holds a name to: it becomes their host account,
# their IAM user and the role session name, so a key made under another
# spelling is one the acceptance never finds.
if [[ -n "$ACCOUNT" ]]; then
  if (( ! WITH_AWS )); then
    cr_error "--account goes with --aws: a named key pair is for a"
    echo "       dev-and-tester, who also needs the AWS CLI." >&2
    exit 2
  fi
  if [[ ! "$ACCOUNT" =~ ^[a-z][a-z0-9]*(_[a-z0-9]+)+$ || ${#ACCOUNT} -gt 32 ]]; then
    cr_error "'${ACCOUNT}' is not a usable account name: firstname_lastname in"
    echo "       lower-case ASCII, at most 32 characters, as you will be onboarded." >&2
    exit 2
  fi
fi
if [[ -n "$REPLACE_KEY" ]]; then
  if [[ -z "$ACCOUNT" ]]; then
    cr_error "--replace-key goes with --account, which names the pair it replaces."
    exit 2
  fi
  if [[ "$REPLACE_KEY" != "retired" && ! "$REPLACE_KEY" =~ ^SHA256:[A-Za-z0-9+/]{43}$ ]]; then
    cr_error "--replace-key takes the SHA256 fingerprint of the pair to retire,"
    echo "       as ssh-keygen -l prints it, or the word retired." >&2
    exit 2
  fi
fi
if [[ -n "$DEAD_PROFILE" && "$REPLACE_KEY" != "retired" ]]; then
  cr_error "--profile goes with --replace-key retired."
  exit 2
fi
if [[ -n "$DEAD_PROFILE" && "$DEAD_PROFILE" != "$ACCOUNT" ]]; then
  cr_error "--profile names the account's own profile, ${ACCOUNT}. A different"
  echo "       profile proves nothing about whether this pair's identity is retired." >&2
  exit 2
fi

# ── Pinned downloads ─────────────────────────────────────────────────────────
#
# Each is the exact file this script installs and the checksum it must match,
# read from the one tool-version list, ops/tool-versions.env, rather than held
# here, so a bump moves one line. A placeholder or a malformed digest stops the
# run before anything is installed; the guard below refuses a list that
# disagrees with .python-version, .nvmrc or the workflow.
# shellcheck source=lib/tool-versions.sh
source "${REPO_ROOT}/scripts/lib/tool-versions.sh"
PINNED_DOWNLOADS=(PYTHON_VERSION PYTHON_URL PYTHON_SHA256 NVM_VERSION NVM_URL NVM_SHA256
  GITLEAKS_VERSION GITLEAKS_URL GITLEAKS_SHA256 TERRAFORM_VERSION TERRAFORM_URL TERRAFORM_SHA256
  AWS_CLI_VERSION AWS_CLI_URL AWS_CLI_SHA256 JQ_VERSION JQ_URL JQ_SHA256
  AGE_VERSION AGE_URL AGE_SHA256 SQLITE_VERSION FFMPEG_VERSION)
tool_pins_ok "${PINNED_DOWNLOADS[@]}" || cr_die "the tool-version list is not usable (reason above); nothing was installed."
for pin_key in "${PINNED_DOWNLOADS[@]}"; do
  tool_pin "$pin_key"
  printf -v "$pin_key" '%s' "$TOOL_PIN_VALUE"
done

# sqlite3, jq, age and ffmpeg are not here: each is installed at its pinned
# version below, because apt offers whatever version the release carries.
APT_PACKAGES=(build-essential python3 python3-venv python3-pip git unzip zip
  ca-certificates curl openssh-client rsync gpg lsof)

# ── Seams ────────────────────────────────────────────────────────────────────
#
# A test replaces the package manager, the downloader and the install locations
# with stand-ins. A run that uses one says so, because a stubbed run proves
# nothing about the machine.
BIN_DIR="${SETUP_DEV_BIN_DIR:-${HOME}/.local/bin}"
PYTHON_ROOT="${SETUP_DEV_PYTHON_ROOT:-${HOME}/.local/share/footbag/python}"
APT="${SETUP_DEV_APT:-sudo apt-get}"
DPKG_QUERY="${SETUP_DEV_DPKG_QUERY:-dpkg-query}"
ALTERNATIVES="${SETUP_DEV_ALTERNATIVES:-sudo update-alternatives}"
SYSTEM_PYTHON3="${SETUP_DEV_SYSTEM_PYTHON3:-/usr/bin/python3}"
DIST_PACKAGES="${SETUP_DEV_DIST_PACKAGES:-/usr/lib/python3/dist-packages}"
FETCH="${SETUP_DEV_FETCH:-curl -fsSL -o}"
GITHUB_GIT="${SETUP_DEV_GIT:-git}"
APT_CACHE="${SETUP_DEV_APT_CACHE:-apt-cache}"
APT_MARK="${SETUP_DEV_APT_MARK:-sudo apt-mark}"
OS_RELEASE="${SETUP_DEV_OS_RELEASE:-/etc/os-release}"
DPKG="${SETUP_DEV_DPKG:-sudo dpkg}"
DPKG_UPDATES="${SETUP_DEV_DPKG_UPDATES:-/var/lib/dpkg/updates}"
NVM_DIR="${NVM_DIR:-${HOME}/.nvm}"
for seam in SETUP_DEV_BIN_DIR SETUP_DEV_PYTHON_ROOT SETUP_DEV_APT SETUP_DEV_DPKG_QUERY SETUP_DEV_FETCH \
  SETUP_DEV_ALTERNATIVES SETUP_DEV_SYSTEM_PYTHON3 SETUP_DEV_DIST_PACKAGES SETUP_DEV_GIT \
  SETUP_DEV_APT_CACHE SETUP_DEV_APT_MARK SETUP_DEV_OS_RELEASE SETUP_DEV_DPKG SETUP_DEV_DPKG_UPDATES; do
  if [[ -n "${!seam:-}" ]]; then
    echo "SYNTHETIC: ${seam} is set -- this run proves nothing about this machine." >&2
    cr_unproved "what this machine holds: ${seam} stood in for it"
  fi
done

# ── The pins must agree with what the push gate reads ────────────────────────
pin_mismatch=0
want_python="$(tr -d '[:space:]' 2>/dev/null < .python-version || true)"
want_node="$(tr -d '[:space:]v' 2>/dev/null < .nvmrc || true)"
want_gitleaks="$(_tool_report_pin GITLEAKS_VERSION .github/workflows/ci.yml)"
want_terraform="$(_tool_report_pin terraform_version .github/workflows/ci.yml)"
[[ "$want_python" == "$PYTHON_VERSION" ]] || { cr_error ".python-version says ${want_python:-nothing}; this script installs ${PYTHON_VERSION}."; pin_mismatch=1; }
[[ -n "$want_node" ]] || { cr_error ".nvmrc is missing or empty."; pin_mismatch=1; }
[[ "$want_gitleaks" == "$GITLEAKS_VERSION" ]] || { cr_error "the workflow pins gitleaks ${want_gitleaks}; this script installs ${GITLEAKS_VERSION}."; pin_mismatch=1; }
[[ "$want_terraform" == "$TERRAFORM_VERSION" ]] || { cr_error "the workflow pins Terraform ${want_terraform}; this script installs ${TERRAFORM_VERSION}."; pin_mismatch=1; }
if (( pin_mismatch )); then
  echo "       Update the pinned lines in ops/tool-versions.env to match. Nothing changed." >&2
  exit 1
fi

PY_MINOR="${PYTHON_VERSION%.*}"
export PATH="${BIN_DIR}:${PATH}"

# ── Detection ────────────────────────────────────────────────────────────────
# The interpreter apt's own module was built for, read from the module's file
# name (apt_pkg.cpython-310-... is Python 3.10), or nothing where apt has none.
distro_python() {
  local so
  so="$(ls "${DIST_PACKAGES}"/apt_pkg.cpython-3*-*.so 2>/dev/null | head -1 || true)"
  [[ -n "$so" ]] || return 0
  printf 'python3.%s\n' "$(basename "$so" | sed -E 's/^apt_pkg\.cpython-3([0-9]+)-.*/\1/')"
}
system_python_ok() {
  [[ -z "$(distro_python)" ]] && return 0
  "$SYSTEM_PYTHON3" -c 'import apt_pkg' >/dev/null 2>&1
}
# A dpkg run that stopped part way leaves its pending status records in the
# updates directory, numbered; that is what apt reads to refuse ("dpkg was
# interrupted"), so it is what decides here.
dpkg_interrupted() { compgen -G "${DPKG_UPDATES}/[0-9]*" >/dev/null; }
# The packages dpkg holds in a half-done state: unpacked but not configured,
# half configured or installed, waiting on a trigger, or marked for
# reinstallation (the second letter of dpkg's status abbreviation, or an R
# third). Finishing an interrupted run can leave some, when one waits on a
# package the run never got to unpack; apt's repair installs what they need.
dpkg_unfinished() {
  # The abbreviation is padded with spaces to three letters, so the package
  # name is split off at a separator rather than at the first space.
  { $DPKG_QUERY -W -f='${db:Status-Abbrev}|${Package}\n' 2>/dev/null || true; } \
    | { grep -E '^.[UFHWt]|^..R' || [[ $? == 1 ]]; } | cut -d'|' -f2 | sed '/^$/d' | tr '\n' ' ' | sed 's/ $//'
}
apt_missing() {
  local pkg status
  for pkg in "${APT_PACKAGES[@]}"; do
    status="$($DPKG_QUERY -W -f='${Status}' "$pkg" 2>/dev/null || true)"
    [[ "$status" == "install ok installed" ]] || printf '%s\n' "$pkg"
  done
}
python_ok() {
  command -v "python${PY_MINOR}" >/dev/null 2>&1 \
    && [[ "$("python${PY_MINOR}" -c 'import platform; print(platform.python_version())' 2>/dev/null)" == "$PYTHON_VERSION" ]]
}
node_ok() { command -v node >/dev/null 2>&1 && [[ "$(node -v 2>/dev/null | tr -d v)" == "$want_node" ]]; }
tool_ok() { [[ -z "$(_tool_report_check "$1" "$REPO_ROOT")" ]]; }
# The two Python environments, judged by whether they work at the pinned version
# and already satisfy their hash-pinned requirements, never by a file existing.
legacy_env_ok() {
  local dir
  dir="$(footbag_venv_dir pipeline fail 2>/dev/null)" || return 1
  footbag_venv_healthy "$dir" legacy_data/requirements.txt
}
seeder_env_ok() { footbag_venv_healthy scripts/.venv scripts/requirements.txt; }
aws_ok() { command -v aws >/dev/null 2>&1 && [[ "$(aws --version 2>&1)" == "aws-cli/${AWS_CLI_VERSION} "* ]]; }
# The revision the lock-pinned Playwright expects, read from its own manifest.
# Read as a file: the package does not export it, so a require() of it fails.
# Playwright writes INSTALLATION_COMPLETE only once a browser is fully unpacked,
# so an interrupted download leaves a folder without it; the folder alone is not
# the outcome. PLAYWRIGHT_BROWSERS_PATH moves the location, as Playwright does.
chromium_ok() {
  local revision
  revision="$(jq -r '.browsers[] | select(.name == "chromium") | .revision' \
    node_modules/playwright-core/browsers.json 2>/dev/null || true)"
  [[ -n "$revision" && -f "${PLAYWRIGHT_BROWSERS_PATH:-${HOME}/.cache/ms-playwright}/chromium-${revision}/INSTALLATION_COMPLETE" ]]
}

NAMED_KEY="${HOME}/.ssh/id_ed25519_${ACCOUNT}"
NAMED_KEY_TILDE="~/.ssh/id_ed25519_${ACCOUNT}"
# The SHA256 fingerprint of the pair at the named path, or nothing.
named_key_sha() { ssh-keygen -l -f "${NAMED_KEY}.pub" 2>/dev/null | awk '{print $2}'; }

# What the named key pair needs: nothing, "create", or "replace". Settled before
# the plan, so a half pair or an unreadable one stops the run before anything
# is installed.
KEY_ACTION=""
KEY_NOTE=""
if [[ -n "$ACCOUNT" ]]; then
  if [[ -e "$NAMED_KEY" && ! -e "${NAMED_KEY}.pub" ]] || [[ ! -e "$NAMED_KEY" && -e "${NAMED_KEY}.pub" ]]; then
    cr_error "only one half of a key pair is at ${NAMED_KEY_TILDE}. Move it aside,"
    echo "       or put its other half beside it, and re-run. Nothing changed." >&2
    exit 1
  fi
  if [[ -e "$NAMED_KEY" ]]; then
    current_sha="$(named_key_sha)" || current_sha=""
    if [[ -z "$current_sha" ]]; then
      cr_error "ssh-keygen cannot read ${NAMED_KEY_TILDE}.pub. Nothing changed."
      exit 1
    fi
    if [[ "$REPLACE_KEY" == "retired" ]]; then
      # A pair is retired when the onboarding it was accepted with has ended.
      # The marker the acceptance left says which pair that was; without one,
      # the account's own identity is asked, and only AWS refusing its key as
      # invalid counts as dead. Anything else, an unreachable network included,
      # is not proof, and the pair is kept.
      marker="${NAMED_KEY}.onboarded"
      if [[ -f "$marker" ]]; then
        if [[ "$(cat "$marker")" == "$current_sha" ]]; then
          KEY_ACTION="replace"
          REPLACE_KEY="$current_sha"
        else
          KEY_NOTE="The pair at ${NAMED_KEY_TILDE} is ${current_sha}, not the one accepted (${marker}): it is kept."
        fi
      elif [[ -z "$DEAD_PROFILE" ]]; then
        cr_error "${NAMED_KEY_TILDE} carries no acceptance marker, so nothing here says"
        echo "       it was the pair an onboarding used. Name the account's profile so its" >&2
        echo "       identity can be proved retired first:" >&2
        echo "         --replace-key retired --profile ${ACCOUNT}" >&2
        exit 2
      else
        dead_aws="${SETUP_DEV_AWS_BIN:-aws}"
        [[ "$dead_aws" != "aws" ]] && echo "SYNTHETIC: aws='${dead_aws}' -- the identity proof is a stand-in." >&2
        dead_out="$("$dead_aws" sts get-caller-identity --profile "$DEAD_PROFILE" --output text 2>&1 || true)"
        case "$dead_out" in
          *InvalidClientTokenId*|*"security token included in the request is invalid"*)
            KEY_ACTION="replace"
            REPLACE_KEY="$current_sha"
            echo "== AWS refuses the ${DEAD_PROFILE} key as invalid: that identity is retired."
            ;;
          *"arn:aws:"*)
            cr_error "the ${DEAD_PROFILE} identity still works, so the pair at ${NAMED_KEY_TILDE}"
            echo "       is not retired. Offboard first; nothing changed." >&2
            exit 1
            ;;
          *)
            cr_error "could not prove the ${DEAD_PROFILE} identity retired:"
            printf '         %s\n' "$dead_out" >&2
            echo "       Only AWS refusing the key as invalid counts. Nothing changed." >&2
            exit 1
            ;;
        esac
      fi
    elif [[ -n "$REPLACE_KEY" && "$current_sha" == "$REPLACE_KEY" ]]; then
      KEY_ACTION="replace"
    elif [[ -n "$REPLACE_KEY" ]]; then
      KEY_NOTE="The pair at ${NAMED_KEY_TILDE} is ${current_sha}, not ${REPLACE_KEY}: already replaced, so it is kept."
    fi
  else
    KEY_ACTION="create"
  fi
fi

# What the dev-tester link needs: nothing, "link", or "clone" (then link).
# Settled before the plan, so something other than a link in its place stops
# the run before anything is installed. A link that already resolves is kept
# wherever it points; one that resolves to nothing is replaced, losing nothing.
# The probe and the clone run with BatchMode, so a key passphrase or an unknown
# host key is reported as no access rather than prompting mid-run.
DEVTESTER_LINK="footbag_dev_tester_repo"
DEVTESTER_TARGET="../footbag-dev-tester"
DEVTESTER_DIR="$(dirname "$REPO_ROOT")/footbag-dev-tester"
DEVTESTER_ACTION=""
DEVTESTER_NOTE=""
DEVTESTER_URL=""
if [[ -L "$DEVTESTER_LINK" && -d "$DEVTESTER_LINK" ]]; then
  :
elif [[ -e "$DEVTESTER_LINK" && ! -L "$DEVTESTER_LINK" ]]; then
  cr_error "${DEVTESTER_LINK} exists and is not a link. Move it aside and re-run."
  echo "       Nothing changed." >&2
  exit 1
elif [[ -d "${DEVTESTER_DIR}/.git" ]]; then
  DEVTESTER_ACTION="link"
elif [[ -e "$DEVTESTER_DIR" ]]; then
  DEVTESTER_NOTE="Bug intake is not linked: ${DEVTESTER_DIR} exists and is not a clone, so it is left alone."
else
  origin="$(git remote get-url origin 2>/dev/null || true)"
  owner=""
  case "$origin" in
    git@github.com:*/*) owner="${origin#git@github.com:}" ;;
    https://github.com/*/*|ssh://git@github.com/*/*) owner="${origin#*github.com/}" ;;
  esac
  owner="${owner%%/*}"
  if [[ -z "$owner" ]]; then
    DEVTESTER_NOTE="Bug intake is not linked: this checkout has no GitHub origin to take the owner from."
  else
    DEVTESTER_URL="git@github.com:${owner}/footbag-dev-tester.git"
    if GIT_SSH_COMMAND="ssh -o BatchMode=yes" "$GITHUB_GIT" ls-remote "$DEVTESTER_URL" >/dev/null 2>&1; then
      DEVTESTER_ACTION="clone"
    else
      DEVTESTER_NOTE="Bug intake is not linked: GitHub did not admit this machine to ${DEVTESTER_URL} (no invitation accepted yet, or no SSH key GitHub knows; ssh -T git@github.com shows which). Re-run once it does."
    fi
  fi
fi

# What the Docker engine needs: nothing, or "install" (the pinned docker-ce and
# docker-ce-cli, then a hold). Only where the engine is off the pin and Docker's
# own apt package is what is installed; anything else keeps the report below.
# The pin is the apt version string for one Ubuntu release; the same build for
# the running release carries the same version before its "~ubuntu" suffix.
DOCKER_ACTION=""
DOCKER_NOTE=""
DOCKER_PACKAGE_WANT=""
DOCKER_ENGINE_WANT=""
os_release_value() {
  sed -n "s/^$1=//p" "$OS_RELEASE" 2>/dev/null | tr -d '"' | sed -n '1p'
}
if ! tool_ok docker; then
  docker_pin="$(_tool_report_list_pin DOCKER_ENGINE_WORKSTATION "$REPO_ROOT")"
  DOCKER_ENGINE_WANT="${docker_pin#*:}"
  DOCKER_ENGINE_WANT="${DOCKER_ENGINE_WANT%%-*}"
  docker_installed="$($DPKG_QUERY -W -f='${Status}|${Version}' docker-ce 2>/dev/null || true)"
  docker_have=""
  # A held package reads "hold ok installed", and this script holds docker-ce
  # after every install, so both wanted states count as installed.
  [[ "$docker_installed" == "install ok installed|"* || "$docker_installed" == "hold ok installed|"* ]] \
    && docker_have="${docker_installed#*|}"
  os_id="$(os_release_value ID)"
  os_version="$(os_release_value VERSION_ID)"
  os_codename="$(os_release_value VERSION_CODENAME)"
  if [[ -z "$docker_have" ]]; then
    DOCKER_NOTE="Docker's own apt package (docker-ce) is not installed, so the engine is left to the developer onboarding guide."
  elif [[ "$os_id" != "ubuntu" || -z "$os_version" || -z "$os_codename" ]]; then
    DOCKER_NOTE="this is not an Ubuntu release the script can name a Docker build for (${OS_RELEASE} says ${os_id:-nothing}), so the engine is left to the developer onboarding guide."
  else
    DOCKER_PACKAGE_WANT="${docker_pin%%~*}~ubuntu.${os_version}~${os_codename}"
    # Read whole before it is searched: under pipefail, a grep -q that stops at
    # its first match makes the listing's own exit a failure.
    docker_offered="$($APT_CACHE madison docker-ce 2>&1 || true)"
    if [[ "$docker_have" == "$DOCKER_PACKAGE_WANT" ]]; then
      DOCKER_NOTE="docker-ce is already ${DOCKER_PACKAGE_WANT}, so what is wrong is the engine itself, not its version (above)."
    elif grep -qF "| ${DOCKER_PACKAGE_WANT} |" <<< "$docker_offered"; then
      DOCKER_ACTION="install"
    else
      DOCKER_NOTE="Docker's apt repository offers no docker-ce ${DOCKER_PACKAGE_WANT} for this release (apt-cache madison docker-ce lists what it has)."
    fi
  fi
fi

PLAN=()
system_python_ok || PLAN+=("system python3: point it back at Ubuntu's own $(distro_python), which apt's tools need")
DPKG_UNFINISHED="$(dpkg_unfinished)"
if dpkg_interrupted || [[ -n "$DPKG_UNFINISHED" ]]; then
  PLAN+=("dpkg: finish the package changes an earlier run left half done (dpkg --configure -a, then apt's repair${DPKG_UNFINISHED:+ for ${DPKG_UNFINISHED}}), which apt refuses to work past")
fi
mapfile -t MISSING_APT < <(apt_missing)
(( ${#MISSING_APT[@]} )) && PLAN+=("apt: install ${MISSING_APT[*]}")
[[ "$DOCKER_ACTION" == "install" ]] && PLAN+=("docker: install engine ${DOCKER_ENGINE_WANT} (docker-ce and docker-ce-cli ${DOCKER_PACKAGE_WANT}, replacing ${docker_have}) and hold it there; running containers stop while it restarts")
python_ok || PLAN+=("python: install CPython ${PYTHON_VERSION} as ${BIN_DIR}/python${PY_MINOR}")
node_ok || PLAN+=("node: install Node ${want_node} with nvm ${NVM_VERSION}")
tool_ok gitleaks || PLAN+=("gitleaks: install ${GITLEAKS_VERSION} into ${BIN_DIR}")
tool_ok terraform || PLAN+=("terraform: install ${TERRAFORM_VERSION} into ${BIN_DIR}")
tool_ok jq || PLAN+=("jq: install ${JQ_VERSION} into ${BIN_DIR}")
tool_ok age || PLAN+=("age: install ${AGE_VERSION} into ${BIN_DIR}")
tool_ok sqlite3 || PLAN+=("sqlite3: build ${SQLITE_VERSION} into ${BIN_DIR} (scripts/build-sqlite3.sh; needs docker)")
{ tool_ok ffmpeg && tool_ok ffprobe; } \
  || PLAN+=("ffmpeg: install production's ${FFMPEG_VERSION} into ${BIN_DIR} (scripts/ffmpeg-pinned.sh; needs docker)")
npm_deps_current "$REPO_ROOT" || PLAN+=("npm: install dependencies from the lockfile (npm ci)")
chromium_ok || PLAN+=("playwright: install Chromium with its system libraries")
legacy_env_ok || PLAN+=("python env: build or repair the legacy pipeline environment")
seeder_env_ok || PLAN+=("python env: build or repair the seeder environment")
[[ "$(git rev-parse --git-path hooks 2>/dev/null)" == *.githooks ]] || PLAN+=("git: activate the repository's hooks")
(( WITH_AWS )) && ! aws_ok && PLAN+=("aws: install AWS CLI ${AWS_CLI_VERSION} into ${BIN_DIR}")
[[ "$KEY_ACTION" == "create" ]] && PLAN+=("ssh key: create ${NAMED_KEY_TILDE} for ${ACCOUNT}, with no passphrase")
[[ "$KEY_ACTION" == "replace" ]] && PLAN+=("ssh key: set ${NAMED_KEY_TILDE} (${REPLACE_KEY}) aside as ~/.ssh/retired_${ACCOUNT}_<time>, then create a fresh pair")
[[ "$DEVTESTER_ACTION" == "link" ]] && PLAN+=("bug intake: link ${DEVTESTER_LINK} to ${DEVTESTER_TARGET}")
[[ "$DEVTESTER_ACTION" == "clone" ]] && PLAN+=("bug intake: clone ${DEVTESTER_URL} to ${DEVTESTER_DIR}, then link ${DEVTESTER_LINK} to it")

echo "Developer workstation setup for ${REPO_ROOT}"
if (( ${#PLAN[@]} == 0 )); then
  echo "  Nothing to do: every tool is installed at its pinned version."
else
  printf '  %s\n' "${PLAN[@]}"
fi
[[ -n "$KEY_NOTE" ]] && echo "  ${KEY_NOTE}"
if [[ -n "$DEVTESTER_NOTE" ]]; then
  echo "  ${DEVTESTER_NOTE}"
  cr_warn "$DEVTESTER_NOTE"
fi
if ! tool_ok docker && [[ "$DOCKER_ACTION" != "install" ]]; then
  echo "  Docker is not ready and this script cannot fix it: ${DOCKER_NOTE} See the container runtime section of the developer onboarding guide."
  cr_warn "Docker is not ready and this script cannot fix it: ${DOCKER_NOTE} The pinned sqlite3 and ffmpeg builds need it."
fi

if (( CHECK_ONLY )); then
  (( ${#PLAN[@]} == 0 )) && cr_finish
  cr_die "${#PLAN[@]} item(s) above still to install; --check changes nothing."
fi
if (( ${#PLAN[@]} > 0 )); then
  if ! confirm_from_tty "Type 'APPLY' to install the above: " "APPLY"; then
    cr_error "Not confirmed; nothing has been changed."
    exit 1
  fi
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/footbag-setup.XXXXXX")"
cr_cleanup rm -rf "$WORK"

# Downloads a pinned file and refuses it unless its checksum matches.
fetch_verified() {
  local url="$1" sha="$2" out="$3"
  $FETCH "$out" "$url"
  if [[ "$(sha256sum "$out" | cut -d' ' -f1)" != "$sha" ]]; then
    cr_error "${url} does not match its pinned checksum. Nothing from it was installed."
    exit 1
  fi
}

mkdir -p "$BIN_DIR"

# ── 0. The system python3 ────────────────────────────────────────────────────
if ! system_python_ok; then
  distro_py="$(dirname "$SYSTEM_PYTHON3")/$(distro_python)"
  echo "== system python3 -> ${distro_py}"
  if [[ ! -x "$distro_py" ]]; then
    cr_error "apt's module is built for ${distro_py}, which is not installed. Reinstall Ubuntu's python3 package, then re-run. Nothing changed."
    exit 1
  fi
  # --set only chooses among registered alternatives; a python3 repointed by
  # hand, or one never registered, has none, so register Ubuntu's own first.
  if ! grep -qxF "$distro_py" <<< "$($ALTERNATIVES --list python3 2>/dev/null)"; then
    $ALTERNATIVES --install "$SYSTEM_PYTHON3" python3 "$distro_py" 1
  fi
  $ALTERNATIVES --set python3 "$distro_py"
  if ! system_python_ok; then
    cr_error "the system python3 still cannot load apt's module after pointing it at ${distro_py}."
    exit 1
  fi
fi

# ── 0a. An interrupted dpkg run ──────────────────────────────────────────────
# After the system python3, which the packages' own configure scripts may use.
# dpkg --configure -a exits non-zero when a package still waits on one the run
# never unpacked; that is what apt's repair is for, so its exit is not the
# verdict. What the two leave behind is.
if dpkg_interrupted || [[ -n "$(dpkg_unfinished)" ]]; then
  if dpkg_interrupted; then
    echo "== dpkg --configure -a (finishing an interrupted run)"
    if ! $DPKG --configure -a; then
      echo "    dpkg left packages unconfigured (above); apt's repair is next."
    fi
  fi
  if [[ -n "$(dpkg_unfinished)" ]]; then
    echo "== apt's repair for $(dpkg_unfinished)"
    if ! $APT install -f -y; then
      echo "    apt's repair reported errors (above); what it left is checked next."
    fi
  fi
  if dpkg_interrupted; then
    cr_error "dpkg --configure -a ran, and ${DPKG_UPDATES} still shows an interrupted run. Nothing else was installed."
    exit 1
  fi
  if [[ -n "$(dpkg_unfinished)" ]]; then
    cr_error "these packages are still half installed after dpkg --configure -a and apt's repair: $(dpkg_unfinished). Nothing else was installed."
    exit 1
  fi
fi

# ── 1. apt baseline ──────────────────────────────────────────────────────────
if (( ${#MISSING_APT[@]} )); then
  echo "== apt: ${MISSING_APT[*]}"
  # An update can report an error while still refreshing the lists: an extra
  # repository with a stale signing key, or a post-update hook that crashes.
  # It is not the verdict; the install below and the final check are.
  if ! $APT update; then
    cr_warn "apt update reported errors (above); installing from the package lists apt has."
  fi
  $APT install -y "${MISSING_APT[@]}"
fi

# ── 1a. Docker's engine at the workstation pin ───────────────────────────────
# Before the sqlite3 and ffmpeg builds, which run in containers. A hold set at
# an earlier pin is lifted by the install and set again at this one.
if [[ "$DOCKER_ACTION" == "install" ]]; then
  echo "== Docker engine ${DOCKER_ENGINE_WANT} (${DOCKER_PACKAGE_WANT})"
  $APT install -y --allow-downgrades --allow-change-held-packages \
    "docker-ce=${DOCKER_PACKAGE_WANT}" "docker-ce-cli=${DOCKER_PACKAGE_WANT}"
  $APT_MARK hold docker-ce docker-ce-cli
fi

# ── 2. Python ────────────────────────────────────────────────────────────────
if ! python_ok; then
  echo "== CPython ${PYTHON_VERSION}"
  fetch_verified "$PYTHON_URL" "$PYTHON_SHA256" "$WORK/python.tar.gz"
  rm -rf "${PYTHON_ROOT}/${PYTHON_VERSION}"
  mkdir -p "${PYTHON_ROOT}/${PYTHON_VERSION}"
  tar -xzf "$WORK/python.tar.gz" -C "${PYTHON_ROOT}/${PYTHON_VERSION}"
  ln -sfn "${PYTHON_ROOT}/${PYTHON_VERSION}/python/bin/python${PY_MINOR}" "${BIN_DIR}/python${PY_MINOR}"
fi

# ── 3. Node ──────────────────────────────────────────────────────────────────
if ! node_ok; then
  echo "== Node ${want_node}"
  if [[ ! -s "${NVM_DIR}/nvm.sh" ]]; then
    fetch_verified "$NVM_URL" "$NVM_SHA256" "$WORK/nvm-install.sh"
    NVM_DIR="$NVM_DIR" bash "$WORK/nvm-install.sh"
  fi
  # shellcheck disable=SC1091
  set +u; source "${NVM_DIR}/nvm.sh"; nvm install "$want_node"; nvm alias default "$want_node"; set -u
fi

# ── 4. gitleaks ──────────────────────────────────────────────────────────────
if ! tool_ok gitleaks; then
  echo "== gitleaks ${GITLEAKS_VERSION}"
  fetch_verified "$GITLEAKS_URL" "$GITLEAKS_SHA256" "$WORK/gitleaks.tar.gz"
  tar -xzf "$WORK/gitleaks.tar.gz" -C "$WORK" gitleaks
  install -m 0755 "$WORK/gitleaks" "${BIN_DIR}/gitleaks"
fi

# ── 5. Terraform ─────────────────────────────────────────────────────────────
if ! tool_ok terraform; then
  echo "== Terraform ${TERRAFORM_VERSION}"
  fetch_verified "$TERRAFORM_URL" "$TERRAFORM_SHA256" "$WORK/terraform.zip"
  unzip -o -q "$WORK/terraform.zip" terraform -d "$WORK"
  install -m 0755 "$WORK/terraform" "${BIN_DIR}/terraform"
fi

# ── 5a. jq, age and sqlite3, each at its pinned version ──────────────────────
if ! tool_ok jq; then
  echo "== jq ${JQ_VERSION}"
  fetch_verified "$JQ_URL" "$JQ_SHA256" "$WORK/jq"
  install -m 0755 "$WORK/jq" "${BIN_DIR}/jq"
fi
if ! tool_ok age; then
  echo "== age ${AGE_VERSION}"
  fetch_verified "$AGE_URL" "$AGE_SHA256" "$WORK/age.tar.gz"
  tar -xzf "$WORK/age.tar.gz" -C "$WORK" age/age age/age-keygen
  install -m 0755 "$WORK/age/age" "${BIN_DIR}/age"
  install -m 0755 "$WORK/age/age-keygen" "${BIN_DIR}/age-keygen"
fi
if ! tool_ok sqlite3; then
  echo "== sqlite3 ${SQLITE_VERSION}"
  bash "${REPO_ROOT}/scripts/build-sqlite3.sh" --install-dir "$BIN_DIR"
fi
if ! { tool_ok ffmpeg && tool_ok ffprobe; }; then
  echo "== ffmpeg ${FFMPEG_VERSION}"
  bash "${REPO_ROOT}/scripts/ffmpeg-pinned.sh" --install "$BIN_DIR"
fi

# ── 6. npm dependencies ──────────────────────────────────────────────────────
if ! npm_deps_current "$REPO_ROOT"; then
  echo "== npm ci"
  npm ci
fi

# ── 7. Playwright Chromium ───────────────────────────────────────────────────
if ! chromium_ok; then
  echo "== Playwright Chromium"
  npx playwright install --with-deps chromium
fi

# ── 8. Python environments, each through its own builder ─────────────────────
echo "== Python environments"
bash legacy_data/run_pipeline.sh venv
seeder_env_ensure "$REPO_ROOT"

# ── 9. Git hooks ─────────────────────────────────────────────────────────────
bash scripts/install-git-hooks.sh

# ── 10. AWS CLI, with --aws only ─────────────────────────────────────────────
if (( WITH_AWS )) && ! aws_ok; then
  echo "== AWS CLI ${AWS_CLI_VERSION}"
  fetch_verified "$AWS_CLI_URL" "$AWS_CLI_SHA256" "$WORK/awscli.zip"
  unzip -o -q "$WORK/awscli.zip" -d "$WORK"
  "$WORK/aws/install" --install-dir "${HOME}/.local/aws-cli" --bin-dir "$BIN_DIR" --update
fi

# ── 11. The named key pair, dev-and-testers only ─────────────────────────────
# Moved aside, never deleted: the retired pair may still open something else
# this machine uses, and an offboard has already made it useless on staging.
if [[ "$KEY_ACTION" == "replace" ]]; then
  retired="${HOME}/.ssh/retired_${ACCOUNT}_$(date -u +%Y%m%dT%H%M%SZ)"
  mv -n -- "$NAMED_KEY" "$retired"
  mv -n -- "${NAMED_KEY}.pub" "${retired}.pub"
  # The acceptance marker describes the pair it sits beside, so it goes with it.
  [[ -e "${NAMED_KEY}.onboarded" ]] && mv -n -- "${NAMED_KEY}.onboarded" "${retired}.onboarded"
  if [[ -e "$NAMED_KEY" || -e "${NAMED_KEY}.pub" ]]; then
    cr_error "could not move ${NAMED_KEY_TILDE} aside. Nothing was created."
    exit 1
  fi
  echo "== ${REPLACE_KEY} set aside as ${retired}"
fi
if [[ -n "$KEY_ACTION" ]]; then
  echo "== ssh key ${NAMED_KEY_TILDE}"
  mkdir -p -m 700 "${HOME}/.ssh"
  # No passphrase: the pair opens only a staging-only identity that offboarding
  # retires, and a prompt on every connection of a deploy buys nothing more.
  ssh-keygen -q -t ed25519 -N '' -f "$NAMED_KEY" -C "${ACCOUNT} footbag"
fi

# ── 12. The dev-tester repository link ───────────────────────────────────────
if [[ "$DEVTESTER_ACTION" == "clone" ]]; then
  echo "== clone ${DEVTESTER_URL}"
  GIT_SSH_COMMAND="ssh -o BatchMode=yes" "$GITHUB_GIT" clone -q "$DEVTESTER_URL" "$DEVTESTER_DIR"
fi
if [[ -n "$DEVTESTER_ACTION" ]]; then
  echo "== link ${DEVTESTER_LINK} -> ${DEVTESTER_TARGET}"
  ln -sfn "$DEVTESTER_TARGET" "$DEVTESTER_LINK"
fi

# ── Verify the outcome ───────────────────────────────────────────────────────
echo ""
remaining=0
system_python_ok || { cr_error "still broken: the system python3 cannot load apt's module"; remaining=1; }
legacy_env_ok || { cr_error "still broken: the legacy pipeline Python environment"; remaining=1; }
seeder_env_ok || { cr_error "still broken: the seeder Python environment (scripts/.venv)"; remaining=1; }
python_ok || { cr_error "still missing: CPython ${PYTHON_VERSION}"; remaining=1; }
node_ok || { cr_error "still missing: Node ${want_node} (open a new shell so nvm is on PATH, then re-run)"; remaining=1; }
npm_deps_current "$REPO_ROOT" || { cr_error "still missing: npm dependencies at the lockfile's versions"; remaining=1; }
chromium_ok || { cr_error "still missing: Playwright's Chromium"; remaining=1; }
if [[ "$DOCKER_ACTION" == "install" ]] && ! tool_ok docker; then
  cr_error "still not at the pin: the docker engine ($(_tool_report_check docker "$REPO_ROOT"))"
  remaining=1
fi
if (( WITH_AWS )) && ! aws_ok; then
  cr_error "still missing: AWS CLI ${AWS_CLI_VERSION} (an older one earlier on PATH shadows ${BIN_DIR}/aws)"
  remaining=1
fi
if [[ -n "$DEVTESTER_ACTION" ]] && ! git -C "$DEVTESTER_LINK" rev-parse --git-dir >/dev/null 2>&1; then
  cr_error "still missing: ${DEVTESTER_LINK}, the link to the dev-tester clone"
  remaining=1
fi
# The report names what is left; the loop below is what decides the verdict, and
# lists each pinned tool still missing in the closing report.
tool_report node python3 sqlite3 ffmpeg ffprobe jq age docker gitleaks terraform || true
for tool in sqlite3 ffmpeg ffprobe jq age gitleaks terraform; do
  tool_ok "$tool" || { cr_error "still missing: ${tool} at its pinned version"; remaining=1; }
done
case ":${PATH#"${BIN_DIR}:"}:" in
  *":${BIN_DIR}:"*) ;;
  *) cr_warn "${BIN_DIR} is not on your login PATH; Ubuntu adds it at the next login once it exists." ;;
esac

# What the holder who onboards them needs, read from the pair itself and from
# the address the outside world sees, never from what was meant to happen.
if [[ -n "$ACCOUNT" ]]; then
  # Under pipefail an unreadable or absent pair fails the read, and errexit
  # would end the run there without the message below saying what is missing.
  key_sha="$(named_key_sha)" || key_sha=""
  if [[ ! -f "$NAMED_KEY" || -z "$key_sha" ]]; then
    cr_error "still missing: the key pair ${NAMED_KEY_TILDE}"
    remaining=1
  elif [[ -n "$REPLACE_KEY" && "$key_sha" == "$REPLACE_KEY" ]]; then
    cr_error "still in place: the retired pair ${REPLACE_KEY} at ${NAMED_KEY_TILDE}"
    remaining=1
  else
    address=""
    if $FETCH "$WORK/address" "https://checkip.amazonaws.com" 2>/dev/null; then
      address="$(tr -d '[:space:]' < "$WORK/address")"
    fi
    if [[ ! "$address" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then
      cr_error "could not read the address this machine connects from; re-run when online"
      remaining=1
      address="unknown"
    else
      address="${address}/32"
    fi
    # The staging key is made with no passphrase. A pair that was already at
    # this path is kept as it is, and if it has one, every later step asks for
    # it; said here, where it can still be removed before anything uses it.
    if ! ssh-keygen -y -P '' -f "$NAMED_KEY" >/dev/null 2>&1; then
      echo ""
      cr_warn "your existing key ${NAMED_KEY_TILDE} has a passphrase, which every onboarding step and deploy will ask for; remove it with: ssh-keygen -p -f ${NAMED_KEY_TILDE} -N ''"
      echo "NOTE: your existing key ${NAMED_KEY_TILDE} has a passphrase. The staging"
      echo "key is meant to have none, and with one you will be asked for it again and"
      echo "again during onboarding and every deploy. Remove it now; the key and its"
      echo "fingerprint stay exactly the same, so nothing below changes:"
      echo "  ssh-keygen -p -f ${NAMED_KEY_TILDE} -N ''"
    fi
    echo ""
    # The fingerprint is how the holder proves the key arrived unchanged, which
    # it proves only when it travels apart from the key: sent together, whoever
    # can alter the one can alter the other to match.
    echo "Send these to the holder who onboards you. The public key is safe to"
    echo "share; its private half, ${NAMED_KEY_TILDE}, never leaves this computer:"
    echo "  account:      ${ACCOUNT}"
    echo "  public key:   $(grep -m1 . "${NAMED_KEY}.pub")"
    echo "  address:      ${address}"
    echo "Send this one through a different channel (a text message or a call, not"
    echo "the same email or thread), so they can check the key was not changed on the way:"
    echo "  fingerprint:  ${key_sha}"
    echo "The address is the one this machine reaches the internet from right now."
    echo "Staging admits SSH only from addresses on its allow-list, so send every"
    echo "address you will work from (home, office, and so on). If one changes later,"
    echo "send the new one and the holder updates your list."
  fi
fi

if (( remaining )); then
  echo "Setup incomplete: the items above are still missing." >&2
  exit 1
fi
echo "Setup complete. Re-run any time; it installs only what is missing."
cr_proved "every pinned tool and both Python environments answer at their pins"
cr_finish
