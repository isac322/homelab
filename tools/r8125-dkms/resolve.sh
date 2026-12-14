#!/usr/bin/env bash
# Print the upstream input of the r8125 DKMS package build as a KEY=VALUE line:
#   R8125_TAG  newest release of awesometic/realtek-r8125-dkms, which is also
#              its Debian package version (e.g. 9.018.00-1)
# Used by build.sh and by the workflow's check job, so both agree on what a
# release contains. Requires curl and jq.

set -euo pipefail

REPO=awesometic/realtek-r8125-dkms

auth=()
[ -z "${GH_TOKEN:-}" ] || auth=(-H "Authorization: Bearer $GH_TOKEN")
tag=$(curl -fsSL "${auth[@]}" "https://api.github.com/repos/$REPO/releases?per_page=100" \
  | jq -r '.[] | select((.draft or .prerelease) | not) | .tag_name' \
  | grep -E '^[0-9]+\.[0-9]+\.[0-9]+-[0-9]+$' | sort -V | tail -n1)
[ -n "$tag" ] || { echo "resolve.sh: no release in $REPO" >&2; exit 1; }

echo "R8125_REPO=$REPO"
echo "R8125_TAG=$tag"
