#!/usr/bin/env bash
# Build a DKMS package's module for the newest rock5bp kernel, the way DKMS
# on rock5bp does when the package is installed.
#
# The kernel is the radxa-kernel-rk2410 release $RADXA_KERNEL_TAG, by default
# the newest one of this repository: its headers package is installed in a
# Debian bookworm container (the rock5bp OS), then the DKMS package, then
# `dkms install` runs for that kernel release.
#
# Usage (arm64 host with docker and gh; GH_TOKEN for gh):
#   [RADXA_KERNEL_TAG=<release tag>] dkms-check.sh <dkms module name> <dkms module version> <package .deb>

set -euo pipefail

[ $# = 3 ] || { echo "usage: $0 <module> <version> <package.deb>" >&2; exit 2; }
MODULE=$1 VERSION=$2 DEB=$(realpath "$3")
REPO=${GITHUB_REPOSITORY:-isac322/homelab}

[ "$(uname -m)" = aarch64 ] || { echo "dkms-check.sh: needs an arm64 host" >&2; exit 1; }

tag=${RADXA_KERNEL_TAG:-$(gh release list --repo "$REPO" --limit 100 --exclude-drafts --exclude-pre-releases \
  --json tagName,publishedAt \
  --jq '[.[] | select(.tagName | startswith("radxa-kernel-rk2410-"))] | sort_by(.publishedAt) | last | .tagName // empty')}
[ -n "$tag" ] || { echo "dkms-check.sh: no radxa-kernel-rk2410 release in $REPO" >&2; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
gh release download "$tag" --repo "$REPO" --dir "$work" --pattern 'linux-headers-*-rk2410_*_arm64.deb'
cp "$DEB" "$work/"
headers=$(cd "$work" && ls linux-headers-*-rk2410_*_arm64.deb)
krel=${headers#linux-headers-}
krel=${krel%%_*}
echo "$MODULE $VERSION for $krel ($tag)"

docker run --rm -v "$work":/work -w /work \
  -e DEBIAN_FRONTEND=noninteractive \
  -e MODULE="$MODULE" -e VERSION="$VERSION" -e KREL="$krel" \
  -e HEADERS="$headers" -e PKG="${DEB##*/}" \
  debian:bookworm bash -c '
set -euo pipefail
apt-get update -qq
apt-get install -y -qq --no-install-recommends "./$HEADERS" >/dev/null
# The package postinst may already build for $KREL; --force rebuilds it here,
# where a failure fails this check.
apt-get install -y -qq --no-install-recommends "./$PKG" >/dev/null
dkms install --force -m "$MODULE" -v "$VERSION" -k "$KREL"
dkms status -m "$MODULE" -v "$VERSION" -k "$KREL"
find "/lib/modules/$KREL/updates" -name "*.ko*" -exec modinfo -F vermagic {} \; -print
'
