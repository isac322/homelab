#!/usr/bin/env bash
# Print the upstream input of the r8125 DKMS package build as KEY=VALUE lines:
#   R8125_REPO     ewaldc/realtek-r8125-dkms (ewaldc's rewrite of the Realtek
#                  vendor driver; it does not fix the stale frame tails seen
#                  on rock5bp, patches/0003 checks for them, see #385)
#   R8125_COMMIT   head of its default branch, or $R8125_COMMIT when set
#   R8125_DATE     that commit's committer date, UTC, as YYYYMMDD
#   R8125_VERSION  driver version in src/r8125.h at that commit (RTL8125_VERSION),
#                  which is also the DKMS module version (e.g. 9.014.01)
# Upstream publishes no release for most changes, so the build tracks commits.
# Used by build.sh and by the workflow's check job, so both agree on what a
# release contains. Requires curl and jq.

set -euo pipefail

REPO=ewaldc/realtek-r8125-dkms

auth=()
[ -z "${GH_TOKEN:-}" ] || auth=(-H "Authorization: Bearer $GH_TOKEN")
api() { curl -fsSL "${auth[@]}" "https://api.github.com/repos/$REPO$1"; }

ref=${R8125_COMMIT:-$(api "" | jq -r .default_branch)}
commit_json=$(api "/commits/$ref")
commit=$(jq -r .sha <<<"$commit_json")
date=$(jq -r .commit.committer.date <<<"$commit_json")
version=$(curl -fsSL "https://raw.githubusercontent.com/$REPO/$commit/src/r8125.h" \
  | sed -nE 's/^#define RTL8125_VERSION "([0-9]+\.[0-9]+\.[0-9]+)".*/\1/p')
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo "resolve.sh: bad commit '$commit' for $ref" >&2; exit 1; }
[ -n "$version" ] || { echo "resolve.sh: no RTL8125_VERSION in $REPO@$commit src/r8125.h" >&2; exit 1; }

echo "R8125_REPO=$REPO"
echo "R8125_COMMIT=$commit"
echo "R8125_DATE=$(date -u -d "$date" +%Y%m%d)"
echo "R8125_VERSION=$version"
