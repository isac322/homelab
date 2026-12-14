#!/usr/bin/env bash
# Print the build revision: the number of commits in the current git history
# that changed a build input (build.sh, resolve.sh, patches, packaging).
#
# The revision becomes part of the package version (`-isac<rev>`) and the
# release tag, so every merged change to the build produces a new release
# whose package outranks the previous build of the same upstream release.
# Requires full git history; a shallow clone undercounts.

set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

if [ "$(git -C "$SCRIPT_DIR" rev-parse --is-shallow-repository)" = "true" ]; then
  echo "revision.sh: shallow clone, cannot count build-input commits" >&2
  exit 1
fi

git -C "$SCRIPT_DIR" rev-list --count HEAD -- build.sh resolve.sh patches debian dkms.conf.in
