#!/usr/bin/env bash
# Print the upstream inputs of the ODROID-N2+ kernel build as KEY=VALUE lines:
#   STABLE_VERSION  newest kernel.org release of the series (merged in)
#   ODROID_SHA      head of Hardkernel's odroid-<series>.y branch
#   ODROID_DATE     that commit's committer time, UTC, as YYYYMMDDHHMM
# Used by build.sh and by the workflow's check job, so both agree on what a
# release contains. Requires curl, jq and git.

set -euo pipefail

SERIES=6.18
ODROID_REPO=tobetter/linux
ODROID_BRANCH=odroid-$SERIES.y

stable=$(curl -fsSL https://www.kernel.org/releases.json \
  | jq -r --arg p "$SERIES." '[.releases[].version | select(startswith($p))][0] // empty')
[[ "$stable" =~ ^${SERIES//./\\.}\.[0-9]+$ ]] \
  || { echo "resolve.sh: no $SERIES.x release on kernel.org (got '$stable')" >&2; exit 1; }

sha=$(git ls-remote "https://github.com/$ODROID_REPO.git" "refs/heads/$ODROID_BRANCH" | cut -f1)
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] \
  || { echo "resolve.sh: cannot resolve $ODROID_REPO $ODROID_BRANCH" >&2; exit 1; }

auth=()
[ -z "${GH_TOKEN:-}" ] || auth=(-H "Authorization: Bearer $GH_TOKEN")
committed=$(curl -fsSL "${auth[@]}" "https://api.github.com/repos/$ODROID_REPO/commits/$sha" \
  | jq -r .commit.committer.date)
date=$(date -u -d "$committed" +%Y%m%d%H%M)

echo "SERIES=$SERIES"
echo "ODROID_BRANCH=$ODROID_BRANCH"
echo "STABLE_VERSION=$stable"
echo "ODROID_SHA=$sha"
echo "ODROID_DATE=$date"
