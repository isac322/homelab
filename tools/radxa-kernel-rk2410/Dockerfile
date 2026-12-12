# syntax=docker/dockerfile:1
#
# Build environment for the rock5bp kernel packages. Matches Radxa's own
# release environment (devcontainer on Debian bookworm); the package's
# Build-Depends are installed by build.sh from the checked-out debian/control.
#
# arm64 hosts (ubuntu-24.04-arm, Pi5) build natively. amd64 hosts build with
# Radxa's cross toolchain, which also runs arm64 host tools and therefore
# needs qemu-user binfmt registered on the docker host.
FROM debian:bookworm

ENV DEBIAN_FRONTEND=noninteractive

RUN set -eux; \
    if [ "$(dpkg --print-architecture)" != "arm64" ]; then \
      dpkg --add-architecture arm64; \
    fi; \
    apt-get update; \
    # rsync: kbuild headers_install (bindeb-pkg); Radxa's devcontainer base
    # image ships it, debian:bookworm does not.
    # dwarves: pahole, which generates the kernel and module BTF; libelf-dev:
    # the host tool resolve_btfids that BTF builds also compile.
    apt-get install -y --no-install-recommends \
      build-essential devscripts equivs fakeroot git ca-certificates rsync \
      dwarves libelf-dev

WORKDIR /work
