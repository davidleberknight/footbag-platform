#!/usr/bin/env bash
# publish-archive.sh
#
# The legacy archive's publisher, kept only to refuse. The final capture of the
# old footbag.org site is published to the archive buckets and is never
# published again, and the crawl that produced it is no longer in this
# repository. From now on the archive bucket is the only copy that changes, and
# only through scripts/archive-edit.sh, which pulls, checks and pushes each
# change key by key. A sync from a workstation tree would overwrite and delete
# every such edit, so every run refuses, whatever its flags, before it reads
# anything or reaches AWS.
#
# Usage: bash scripts/publish-archive.sh [any flags]
#
# Exit status: 1 on every run.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

cr_die "the archive is no longer published: the final capture is already in the archive buckets, and its bucket is the source of truth. Change the archive with scripts/archive-edit.sh (pull, check, push)."
