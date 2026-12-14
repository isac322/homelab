# Build environment for the OpenZFS packages of rock5bp (Debian bookworm).
# build.sh installs the Build-Depends of OpenZFS's contrib/debian/control.
FROM debian:bookworm

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential ca-certificates devscripts equivs fakeroot \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /work
