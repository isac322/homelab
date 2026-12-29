#!/usr/bin/env bash
# Build the ODROID-N2+ (n2p1, n2p2) kernel packages.
#
# Source: Hardkernel's kernel tree (tobetter/linux odroid-6.18.y, the tree
# behind the ppa.linuxfactory.or.kr kernels) with the newest 6.18 stable
# release merged in, the way Hardkernel merges stable tags into that branch.
# A merge conflict fails the build.
# Fixes: ../kernel-patches, shared with the other kernel builds.
# Device tree: homelab-n2plus-opp.dtsi adds back the CPU operating points the
# 6.18 N2+ device tree dropped.
# Config: the PPA kernel's own config, with homelab.config merged over it.
# Packaging: the kernel's `make bindeb-pkg`, with the PPA's kernel release
# name (6.18.0-odroid-arm64), so flash-kernel (`Kernel-Flavors: arm64`) and
# the existing boot.scr pick it up like the PPA kernel.
#
# The package version is <stable>-<odroid commit time>+isacbtf.<rev>, which
# outranks the PPA's <stable>-<build time>~<suite> for the same stable.
#
# Usage (arm64 host with docker; CI runs it on ubuntu-24.04-arm):
#   bash tools/odroid-kernel/build.sh
#   # → $BUILD_DIR/out/*.deb (default BUILD_DIR is the current directory)
#
# Env vars (optional; default: resolve.sh / revision.sh output):
#   BUILD_DIR, BUILD_REV, STABLE_VERSION, ODROID_SHA, ODROID_DATE

set -euo pipefail

BUILD_DIR=${BUILD_DIR:-$(pwd)}
SRC_DIR=$BUILD_DIR/src
OUT_DIR=$BUILD_DIR/out
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
BUILDER_IMAGE=odroid-kernel-builder:noble
PPA=http://ppa.linuxfactory.or.kr
# The PPA publishes 6.18 only for its trixie/resolute suites; the config does
# not depend on the suite.
PPA_SUITE=trixie

[ "$(uname -m)" = aarch64 ] || { echo "build.sh: needs an arm64 host" >&2; exit 1; }

# CI passes the check job's values so the build matches the release tag.
given_stable=${STABLE_VERSION:-} given_sha=${ODROID_SHA:-} given_date=${ODROID_DATE:-}
eval "$("$SCRIPT_DIR/resolve.sh")"
STABLE_VERSION=${given_stable:-$STABLE_VERSION}
ODROID_SHA=${given_sha:-$ODROID_SHA}
ODROID_DATE=${given_date:-$ODROID_DATE}
BUILD_REV=${BUILD_REV:-$("$SCRIPT_DIR/revision.sh")}
[[ "$BUILD_REV" =~ ^[1-9][0-9]*$ ]] || { echo "invalid BUILD_REV: '$BUILD_REV'" >&2; exit 1; }
KREL=$SERIES.0-odroid-arm64
PKG_VERSION="${STABLE_VERSION}-${ODROID_DATE}+isacbtf.${BUILD_REV}"
echo "odroid $ODROID_BRANCH@${ODROID_SHA:0:12} + v$STABLE_VERSION → $KREL $PKG_VERSION"

mkdir -p "$SRC_DIR" "$OUT_DIR"
rm -f "$SRC_DIR"/*.deb "$SRC_DIR"/*.changes "$SRC_DIR"/*.buildinfo "$OUT_DIR"/*.deb

echo "[1/4] builder image..."
if ! docker image inspect "$BUILDER_IMAGE" >/dev/null 2>&1; then
  docker build -t "$BUILDER_IMAGE" "$SCRIPT_DIR"
fi

echo "[2/4] $ODROID_BRANCH + v$STABLE_VERSION..."
tree=$SRC_DIR/linux
rm -rf "$tree"
git init -q "$tree"
# Shallow history back to the last stable merge is enough to find the merge
# base; a year covers it while Hardkernel keeps merging stable releases.
since=$(date -u -d '-1 year' +%F)
git -C "$tree" fetch -q --no-tags --shallow-since="$since" \
  https://github.com/tobetter/linux.git "refs/heads/$ODROID_BRANCH"
git -C "$tree" fetch -q --no-tags --shallow-since="$since" \
  https://git.kernel.org/pub/scm/linux/kernel/git/stable/linux.git \
  "refs/tags/v$STABLE_VERSION:refs/tags/v$STABLE_VERSION"
git -C "$tree" checkout -q -B build "$ODROID_SHA"
git -C "$tree" -c user.name=homelab -c user.email=homelab@localhost \
  merge -q --no-edit "v$STABLE_VERSION"
"$SCRIPT_DIR/../kernel-patches/apply.sh" "$tree"
grep -E '^(VERSION|PATCHLEVEL|SUBLEVEL) =' "$tree/Makefile"
n2plus_dts=$tree/arch/arm64/boot/dts/amlogic/meson64_odroidn2_plus.dts
[ -f "$n2plus_dts" ] || { echo "build.sh: ${n2plus_dts#"$tree"/} missing" >&2; exit 1; }
cp "$SCRIPT_DIR/homelab-n2plus-opp.dtsi" "${n2plus_dts%/*}/"
printf '\n#include "homelab-n2plus-opp.dtsi"\n' >> "$n2plus_dts"

echo "[3/4] PPA config + homelab.config..."
cp "$SCRIPT_DIR/homelab.config" "$SRC_DIR/homelab.config"

echo "[4/4] make bindeb-pkg..."
docker run --rm \
  -v "$BUILD_DIR":/work \
  -e HOME=/tmp \
  -e KREL="$KREL" \
  -e PKG_VERSION="$PKG_VERSION" \
  -e PPA="$PPA" \
  -e PPA_SUITE="$PPA_SUITE" \
  -w /work/src/linux \
  "$BUILDER_IMAGE" \
  bash -c '
set -euo pipefail
deb=$(curl -fsSL "$PPA/dists/$PPA_SUITE/main/binary-arm64/Packages.gz" | gunzip \
  | awk -v pkg="linux-image-$KREL" "\$1 == \"Package:\" {p = (\$2 == pkg)} p && \$1 == \"Filename:\" {print \$2}" \
  | sort -V | tail -n1)
[ -n "$deb" ] || { echo "linux-image-$KREL not in the PPA $PPA_SUITE suite" >&2; exit 1; }
echo "base config: $deb"
curl -fsSL -o /tmp/ppa.deb "$PPA/$deb"
dpkg-deb --fsys-tarfile /tmp/ppa.deb | tar -xO "./boot/config-$KREL" > .config
scripts/kconfig/merge_config.sh -m .config /work/src/homelab.config
make olddefconfig
missing=0
while IFS= read -r line; do
  grep -qxF -- "$line" .config || { echo "not in .config: $line"; missing=1; }
done < <(grep -E "^(CONFIG_[A-Z0-9_]+=|# CONFIG_[A-Z0-9_]+ is not set)" /work/src/homelab.config)
[ "$missing" = 0 ]

make -j"$(nproc)" KERNELRELEASE="$KREL" KDEB_PKGVERSION="$PKG_VERSION" \
  KBUILD_BUILD_USER=isac KBUILD_BUILD_HOST=homelab bindeb-pkg
cp -v /work/src/*.deb /work/out/
'

# Bring outputs back under the host user when the container ran as root.
if [ "$(id -u)" != "0" ]; then
  docker run --rm -v "$BUILD_DIR":/work --entrypoint /bin/sh "$BUILDER_IMAGE" \
    -c "chown -R $(id -u):$(id -g) /work/out /work/src"
fi

printf '%s\n' "KREL=$KREL" "PKG_VERSION=$PKG_VERSION" > "$BUILD_DIR/.build-info"
ls -la "$OUT_DIR"
