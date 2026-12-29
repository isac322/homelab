#!/usr/bin/env bash
# Build the rock5bp (ROCK 5B+, rk2410 fork) kernel packages the way Radxa OS
# builds them, plus the homelab config fragment.
#
# Source and packaging come from Radxa's own package repository
# radxa-pkg/linux-rk2410 at a release tag (e.g. 6.1.84-10): that tag pins
# the radxa/kernel commit as the `src` submodule and carries the Debian
# packaging Radxa publishes to its apt repository. The only changes here:
#   * homelab.config is merged after Radxa's config fragments
#   * drivers/nvme/target/tcp.c is replaced by the upstream stable release
#     below plus the local backports in nvmet-tcp/ (see README)
#   * the kernel fixes in ../kernel-patches are applied
#   * the package version becomes <radxa version>+isac.<rev>, so the kernel
#     release is e.g. 6.1.84-10+isac.1-rk2410 and the packages outrank the
#     official build of the same Radxa release
#
# Usage:
#   bash tools/radxa-kernel-rk2410/build.sh
#   # → $BUILD_DIR/out/*.deb (default BUILD_DIR is the current directory)
#
# Env vars (optional):
#   BUILD_DIR       working directory (default: $PWD)
#   RADXA_VERSION   radxa-pkg/linux-rk2410 release tag (default: latest release)
#   RADXA_REV       build revision (default: output of revision.sh, which
#                   needs full git history)
#
# Requirements: docker, git, curl. amd64 hosts additionally need qemu-user
# binfmt registered (see Dockerfile).

set -euo pipefail

BUILD_DIR=${BUILD_DIR:-$(pwd)}
SRC_DIR=$BUILD_DIR/src
OUT_DIR=$BUILD_DIR/out
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
RADXA_REPO=https://github.com/radxa-pkg/linux-rk2410
BUILDER_IMAGE=radxa-kernel-builder:bookworm
# nvmet-tcp transport source: kernel.org stable tarball, sha256 from
# https://cdn.kernel.org/pub/linux/kernel/v6.x/sha256sums.asc
NVMET_TCP_RELEASE=6.1.186
NVMET_TCP_TARBALL_SHA256=eeedc32bbf2448205aff50ee2760a4d87172cf8f8279c1e5930069ad36f6236e

RADXA_REV=${RADXA_REV:-$("$SCRIPT_DIR/revision.sh")}
[[ "$RADXA_REV" =~ ^[1-9][0-9]*$ ]] || { echo "invalid RADXA_REV: '$RADXA_REV'" >&2; exit 1; }

if [ -z "${RADXA_VERSION:-}" ]; then
  RADXA_VERSION=$(curl -sfL -m 30 https://api.github.com/repos/radxa-pkg/linux-rk2410/releases/latest \
    | sed -n 's/^ *"tag_name": *"\([^"]*\)".*/\1/p')
fi
[[ "$RADXA_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+-[0-9]+$ ]] \
  || { echo "invalid RADXA_VERSION: '$RADXA_VERSION'" >&2; exit 1; }
PKG_VERSION="${RADXA_VERSION}+isac.${RADXA_REV}"
echo "Radxa release: $RADXA_VERSION  package version: $PKG_VERSION"

mkdir -p "$SRC_DIR" "$OUT_DIR"

echo "[1/5] builder image..."
if ! docker image inspect "$BUILDER_IMAGE" >/dev/null 2>&1; then
  docker build -t "$BUILDER_IMAGE" "$SCRIPT_DIR"
fi

echo "[2/5] radxa-pkg/linux-rk2410 $RADXA_VERSION + pinned kernel submodule..."
rm -rf "$SRC_DIR/linux-rk2410" "$SRC_DIR"/*.deb "$SRC_DIR"/*.changes "$SRC_DIR"/*.buildinfo
git clone --quiet --depth 1 --branch "$RADXA_VERSION" "$RADXA_REPO" "$SRC_DIR/linux-rk2410"
git -C "$SRC_DIR/linux-rk2410" submodule update --init --depth 1 src
git -C "$SRC_DIR/linux-rk2410" submodule status src

echo "[3/5] nvmet-tcp: linux-$NVMET_TCP_RELEASE tcp.c + local backports, kernel fixes..."
TARBALL="$SRC_DIR/linux-$NVMET_TCP_RELEASE.tar.xz"
if [ ! -f "$TARBALL" ] || ! echo "$NVMET_TCP_TARBALL_SHA256  $TARBALL" | sha256sum -c --status; then
  curl -fsSL -o "$TARBALL" "https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-$NVMET_TCP_RELEASE.tar.xz"
  echo "$NVMET_TCP_TARBALL_SHA256  $TARBALL" | sha256sum -c
fi
tar -xJOf "$TARBALL" "linux-$NVMET_TCP_RELEASE/drivers/nvme/target/tcp.c" \
  > "$SRC_DIR/linux-rk2410/src/drivers/nvme/target/tcp.c"
while IFS= read -r patch; do
  patch -d "$SRC_DIR/linux-rk2410/src" -p1 --forward --batch --fuzz=0 < "$SCRIPT_DIR/nvmet-tcp/$patch"
done < "$SCRIPT_DIR/nvmet-tcp/series"
"$SCRIPT_DIR/../kernel-patches/apply.sh" "$SRC_DIR/linux-rk2410/src"

echo "[4/5] homelab config fragment..."
cp "$SCRIPT_DIR/homelab.config" "$SRC_DIR/linux-rk2410/src/arch/arm64/configs/homelab.config"
# Radxa's Makefile.local sets KERNEL_DEFCONFIG; merge our fragment last.
printf '\nKERNEL_DEFCONFIG += homelab.config\n' >> "$SRC_DIR/linux-rk2410/.github/local/Makefile.local"
# homelab.config builds with DWARF only so pahole can generate BTF. Strip the
# debug sections from installed modules (.BTF is kept); unstripped, the image
# package grows from ~27 MiB to ~280 MiB.
printf 'CUSTOM_MAKE_DEFINITIONS += INSTALL_MOD_STRIP=1\n' >> "$SRC_DIR/linux-rk2410/.github/local/Makefile.local"

echo "[5/5] dpkg-buildpackage (Radxa's debian/rules)..."
docker run --rm \
  -v "$BUILD_DIR":/work \
  -e HOME=/tmp \
  -e PKG_VERSION="$PKG_VERSION" \
  -e RADXA_VERSION="$RADXA_VERSION" \
  -w /work/src/linux-rk2410 \
  "$BUILDER_IMAGE" \
  bash -c '
set -eu
apt-get update
apt-get build-dep -y ./
# The tree is owned by the host user, not root.
git config --global --add safe.directory "*"

DEBEMAIL="isac@runbear.io" DEBFULLNAME="Isac Yoo" \
  dch --newversion "$PKG_VERSION" --distribution unstable --force-distribution \
  "Homelab build of Radxa $RADXA_VERSION with tools/radxa-kernel-rk2410/homelab.config and tools/kernel-patches."

# Same build as Radxa'"'"'s `make deb` (debuild -b --no-sign) without the lintian
# gate. parallel=1 is Radxa'"'"'s setting too: the package Makefile runs
# build-defconfig and build-all as independent prerequisites, so a parallel
# top-level make races them. The kernel itself still builds with -j$(nproc).
DEB_BUILD_OPTIONS=parallel=1 dpkg-buildpackage --no-sign -b
cp -v /work/src/*.deb /work/out/
'

# Bring outputs back under the host user when the container ran as root.
if [ "$(id -u)" != "0" ]; then
  docker run --rm -v "$BUILD_DIR":/work --entrypoint /bin/sh "$BUILDER_IMAGE" \
    -c "chown -R $(id -u):$(id -g) /work/out /work/src"
fi

echo "$RADXA_VERSION" > "$BUILD_DIR/.radxa-version"
ls -la "$OUT_DIR"
