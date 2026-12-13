# Native arm64 builder for the ODROID-N2+ kernel. Ubuntu noble matches
# n2p1/n2p2, so the host programs shipped in the headers package (fixdep,
# modpost, ...) run there for DKMS.
FROM ubuntu:24.04

ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bc bison build-essential ca-certificates cpio curl debhelper dpkg-dev \
      dwarves fakeroot flex git kmod libdw-dev libelf-dev libssl-dev python3 rsync \
      xz-utils zstd \
 && rm -rf /var/lib/apt/lists/*
