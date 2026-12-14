#!/usr/bin/env bash
# Print the upstream input of the OpenZFS package build as a KEY=VALUE line:
#   ZFS_VERSION  highest OpenZFS release version (openzfs/zfs tag zfs-<version>)
# OpenZFS publishes patch releases of older series after newer ones, so the
# version is the highest one, not the most recent release.
# Used by build.sh and by the workflow's check job, so both agree on what a
# release contains. Requires curl and jq.

set -euo pipefail

REPO=openzfs/zfs

auth=()
[ -z "${GH_TOKEN:-}" ] || auth=(-H "Authorization: Bearer $GH_TOKEN")
version=$(curl -fsSL "${auth[@]}" "https://api.github.com/repos/$REPO/releases?per_page=100" \
  | jq -r '.[] | select((.draft or .prerelease) | not) | .tag_name' \
  | sed -nE 's/^zfs-([0-9]+\.[0-9]+\.[0-9]+)$/\1/p' | sort -V | tail -n1)
[ -n "$version" ] || { echo "resolve.sh: no release in $REPO" >&2; exit 1; }

echo "ZFS_VERSION=$version"
