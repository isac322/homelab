#!/usr/bin/env bash
# Build the Realtek r8125 DKMS package for rock5bp (Debian bookworm arm64).
#
# Source: awesometic/realtek-r8125-dkms at its newest release tag (Realtek's
# vendor driver with Debian packaging), built with its own debian/ directory.
# The only change: the package also Provides, Conflicts with and Replaces
# r8125-dkms (Radxa's package name), so radxa-system-config-r8125-dkms, which
# depends on r8125-dkms and maps the RTL8125 PCI ID to the r8125 module, stays
# installed.
#
# The package version is <upstream version>+isac.<rev>.
#
# Usage (arm64 host with docker; CI runs it on ubuntu-24.04-arm):
#   bash tools/r8125-dkms/build.sh
#   # → $BUILD_DIR/out/*.deb (default BUILD_DIR is the current directory)
#
# Env vars (optional; default: resolve.sh / revision.sh output):
#   BUILD_DIR, BUILD_REV, R8125_TAG

set -euo pipefail

BUILD_DIR=${BUILD_DIR:-$(pwd)}
SRC_DIR=$BUILD_DIR/src
OUT_DIR=$BUILD_DIR/out
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

[ "$(uname -m)" = aarch64 ] || { echo "build.sh: needs an arm64 host" >&2; exit 1; }

# CI passes the check job's value so the build matches the release tag.
given_tag=${R8125_TAG:-}
eval "$("$SCRIPT_DIR/resolve.sh")"
R8125_TAG=${given_tag:-$R8125_TAG}
BUILD_REV=${BUILD_REV:-$("$SCRIPT_DIR/revision.sh")}
[[ "$BUILD_REV" =~ ^[1-9][0-9]*$ ]] || { echo "invalid BUILD_REV: '$BUILD_REV'" >&2; exit 1; }
PKG_VERSION="${R8125_TAG}+isac.${BUILD_REV}"
echo "$R8125_REPO $R8125_TAG → realtek-r8125-dkms $PKG_VERSION"

rm -rf "$SRC_DIR" "$OUT_DIR"
mkdir -p "$SRC_DIR/r8125" "$OUT_DIR"
curl -fsSL "https://github.com/$R8125_REPO/archive/refs/tags/$R8125_TAG.tar.gz" \
  | tar -xz -C "$SRC_DIR/r8125" --strip-components=1

docker run --rm \
  -v "$BUILD_DIR":/work \
  -e DEBIAN_FRONTEND=noninteractive \
  -e R8125_TAG="$R8125_TAG" \
  -e PKG_VERSION="$PKG_VERSION" \
  -w /work/src/r8125 \
  debian:bookworm \
  bash -c '
set -euo pipefail
apt-get update -qq
apt-get install -y -qq --no-install-recommends build-essential debhelper dh-dkms dpkg-dev fakeroot >/dev/null

upstream=$(dpkg-parsechangelog -S Version)
[ "$upstream" = "$R8125_TAG" ] || { echo "debian/changelog is $upstream, tag is $R8125_TAG"; exit 1; }

# Fail rather than override relations upstream may add one day.
if grep -qE "^(Provides|Conflicts|Replaces):" debian/control; then
  echo "debian/control already declares package relations:"; cat debian/control; exit 1
fi
sed -i "/^Package: realtek-r8125-dkms\$/a Provides: r8125-dkms\nConflicts: r8125-dkms\nReplaces: r8125-dkms" debian/control
grep -A4 "^Package: realtek-r8125-dkms\$" debian/control

{
  printf "realtek-r8125-dkms (%s) stable; urgency=medium\n\n" "$PKG_VERSION"
  printf "  * Provide, conflict with and replace r8125-dkms (Radxa OS).\n\n"
  printf " -- homelab <homelab@localhost>  %s\n\n" "$(dpkg-parsechangelog -S Date)"
  cat debian/changelog
} > debian/changelog.new
mv debian/changelog.new debian/changelog

dpkg-buildpackage -b -us -uc
cp -v ../realtek-r8125-dkms_"$PKG_VERSION"_*.deb /work/out/
chown -R "$(stat -c %u:%g /work)" /work/out /work/src
'

printf '%s\n' "R8125_TAG=$R8125_TAG" "PKG_VERSION=$PKG_VERSION" > "$BUILD_DIR/.build-info"
ls -la "$OUT_DIR"
