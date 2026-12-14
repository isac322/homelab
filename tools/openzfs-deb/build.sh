#!/usr/bin/env bash
# Build the OpenZFS packages for rock5bp (Debian bookworm arm64): userland,
# libraries and the zfs DKMS source package.
#
# Source: the OpenZFS release tarball (resolve.sh), built with OpenZFS's own
# `make native-deb-utils` (contrib/debian), as OpenZFS documents for Debian.
# No change to the sources or the packaging; the packages keep OpenZFS's
# version, <release>-1.
#
# Usage (arm64 host with docker; CI runs it on ubuntu-24.04-arm):
#   bash tools/openzfs-deb/build.sh
#   # → $BUILD_DIR/out/*.deb (default BUILD_DIR is the current directory)
#
# Env vars (optional; default: resolve.sh output):
#   BUILD_DIR, ZFS_VERSION

set -euo pipefail

BUILD_DIR=${BUILD_DIR:-$(pwd)}
SRC_DIR=$BUILD_DIR/src
OUT_DIR=$BUILD_DIR/out
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
BUILDER_IMAGE=openzfs-deb-builder:bookworm

[ "$(uname -m)" = aarch64 ] || { echo "build.sh: needs an arm64 host" >&2; exit 1; }

# CI passes the check job's value so the build matches the release tag.
[ -n "${ZFS_VERSION:-}" ] || eval "$("$SCRIPT_DIR/resolve.sh")"
echo "OpenZFS $ZFS_VERSION"

rm -rf "$SRC_DIR" "$OUT_DIR"
mkdir -p "$SRC_DIR/zfs" "$OUT_DIR"
curl -fsSL "https://github.com/openzfs/zfs/releases/download/zfs-$ZFS_VERSION/zfs-$ZFS_VERSION.tar.gz" \
  | tar -xz -C "$SRC_DIR/zfs" --strip-components=1

if ! docker image inspect "$BUILDER_IMAGE" >/dev/null 2>&1; then
  docker build -t "$BUILDER_IMAGE" "$SCRIPT_DIR"
fi

docker run --rm \
  -v "$BUILD_DIR":/work \
  -e HOME=/tmp \
  -w /work/src/zfs \
  "$BUILDER_IMAGE" \
  bash -c '
set -euo pipefail
apt-get update -qq
mk-build-deps --install --remove \
  --tool "apt-get -y -qq --no-install-recommends" contrib/debian/control
./configure --with-config=user
DEB_BUILD_OPTIONS="parallel=$(nproc) nocheck" make native-deb-utils
find /work/src -maxdepth 1 -name "openzfs-*.deb" ! -name "*-dbgsym_*" -exec cp -v {} /work/out/ \;
chown -R "$(stat -c %u:%g /work)" /work/out /work/src
'

printf '%s\n' "ZFS_VERSION=$ZFS_VERSION" > "$BUILD_DIR/.build-info"
ls -la "$OUT_DIR"
