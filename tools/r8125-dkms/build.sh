#!/usr/bin/env bash
# Build the Realtek r8125 DKMS package for rock5bp (Debian bookworm arm64).
#
# Source: ewaldc/realtek-r8125-dkms at the commit resolve.sh picks (ewaldc's
# rewrite of the Realtek vendor driver), plus:
#   patches/   fixes not in upstream, applied in order; a patch that no
#              longer applies (e.g. upstream merged it) fails the build
#   debian/    packaging that replaces upstream's control, rules, postinst
#              and prerm: the package is r8125-dkms, the name Radxa OS's
#              radxa-system-config-r8125-dkms depends on, with the DKMS
#              module r8125
#   dkms.conf.in  dkms.conf (upstream gitignores it); bookworm's packaging
#              tools do not substitute the module version, so build.sh does
#
# The package version is <driver version>-isac<rev>+git<commit date>.<commit>,
# e.g. 9.014.01-isac3+git20260511.527bcbe5: it outranks the previous
# hand-built 9.014.01-3, a newer build revision, and a newer upstream commit.
#
# Usage (arm64 host with docker; CI runs it on ubuntu-24.04-arm):
#   bash tools/r8125-dkms/build.sh
#   # → $BUILD_DIR/out/*.deb (default BUILD_DIR is the current directory)
#
# Env vars (optional; default: resolve.sh / revision.sh output):
#   BUILD_DIR, BUILD_REV, R8125_COMMIT

set -euo pipefail

BUILD_DIR=${BUILD_DIR:-$(pwd)}
SRC_DIR=$BUILD_DIR/src
OUT_DIR=$BUILD_DIR/out
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

[ "$(uname -m)" = aarch64 ] || { echo "build.sh: needs an arm64 host" >&2; exit 1; }

# CI passes the check job's commit so the build matches the release tag.
eval "$("$SCRIPT_DIR/resolve.sh")"
BUILD_REV=${BUILD_REV:-$("$SCRIPT_DIR/revision.sh")}
[[ "$BUILD_REV" =~ ^[1-9][0-9]*$ ]] || { echo "invalid BUILD_REV: '$BUILD_REV'" >&2; exit 1; }
SHORT=${R8125_COMMIT:0:8}
PKG_VERSION="${R8125_VERSION}-isac${BUILD_REV}+git${R8125_DATE}.${SHORT}"
echo "$R8125_REPO@$R8125_COMMIT ($R8125_VERSION) → r8125-dkms $PKG_VERSION"

rm -rf "$SRC_DIR" "$OUT_DIR"
mkdir -p "$SRC_DIR/r8125" "$OUT_DIR"
curl -fsSL "https://github.com/$R8125_REPO/archive/$R8125_COMMIT.tar.gz" \
  | tar -xz -C "$SRC_DIR/r8125" --strip-components=1

cd "$SRC_DIR/r8125"
for p in "$SCRIPT_DIR"/patches/*.patch; do
  echo "applying ${p##*/}"
  patch -p1 --forward --batch --no-backup-if-mismatch < "$p"
done
cp "$SCRIPT_DIR"/debian/{control,rules,postinst,prerm} debian/
sed "s/@VERSION@/$R8125_VERSION/" "$SCRIPT_DIR/dkms.conf.in" > dkms.conf
{
  printf 'r8125-dkms (%s) stable; urgency=medium\n\n' "$PKG_VERSION"
  printf '  * %s@%s\n' "$R8125_REPO" "$R8125_COMMIT"
  for p in "$SCRIPT_DIR"/patches/*.patch; do
    printf '  * %s\n' "$(sed -n 's/^Subject: \[PATCH[^]]*\] //p' "$p" | head -n1)"
  done
  printf '\n -- Isac Byeon <isac@runbear.io>  %s\n' "$(date -u -R -d "$R8125_DATE")"
} > debian/changelog
cat debian/changelog

docker run --rm \
  -v "$BUILD_DIR":/work \
  -e DEBIAN_FRONTEND=noninteractive \
  -w /work/src/r8125 \
  debian:bookworm \
  bash -c '
set -euo pipefail
apt-get update -qq
apt-get install -y -qq --no-install-recommends build-essential debhelper dpkg-dev fakeroot >/dev/null
dpkg-buildpackage -b -us -uc
cp -v ../r8125-dkms_*.deb /work/out/
chown -R "$(stat -c %u:%g /work)" /work/out /work/src
'

printf '%s\n' "R8125_COMMIT=$R8125_COMMIT" "R8125_VERSION=$R8125_VERSION" "PKG_VERSION=$PKG_VERSION" \
  > "$BUILD_DIR/.build-info"
ls -la "$OUT_DIR"
