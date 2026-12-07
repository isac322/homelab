# syntax=docker/dockerfile:1
# Pod-local Docker daemon for the agent-builder pod (native sidecar).
# Build context: apps/objects/agent-platform/dockerd. linux/arm64 only.
# No credentials are baked in and the sidecar mounts none.

# issue-agent-authz: the Docker authorization plugin (authz). Go 1.27.4
# matches Dockerfile.builder's GO_VERSION. Pinned by OCI index digest of
# golang:1.27.4-alpine3.24. The table tests gate the build; the binary is
# static (CGO_ENABLED=0) so it runs on the dind image's musl userland.
FROM --platform=$BUILDPLATFORM golang:1.27.4-alpine3.24@sha256:70bd7ddea8b6cbe5d6943cde279d6b67feb10cc924fb9100d1d8757c1575b280 AS authz
ARG TARGETOS TARGETARCH
WORKDIR /src
COPY authz/ ./
RUN go test ./... \
    && CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
       go build -trimpath -ldflags='-s -w' -o /out/issue-agent-authz .

# issue-agent-chown-sweep: the janitor's root-side filesystem helper
# (chown-sweep): fd-anchored, no-follow ownership sweep of worktrees
# and the status/prune-request files. Same toolchain image and gating as authz;
# its one dependency (golang.org/x/sys) is pinned by go.sum.
FROM --platform=$BUILDPLATFORM golang:1.27.4-alpine3.24@sha256:70bd7ddea8b6cbe5d6943cde279d6b67feb10cc924fb9100d1d8757c1575b280 AS chown-sweep
ARG TARGETOS TARGETARCH
WORKDIR /src
COPY chown-sweep/go.mod chown-sweep/go.sum ./
RUN go mod download && go mod verify
COPY chown-sweep/ ./
RUN go test ./... \
    && CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
       go build -trimpath -ldflags='-s -w' -o /out/issue-agent-chown-sweep .

# docker:29.10.0-dind (linux/arm64); matches the builder image's docker:29.10.0-cli.
FROM docker:29.10.0-dind@sha256:4bbc7223f81db790097c6dea42fb93e05b8fead4f0431fbe6ccaba6e8473201c

# The dind image already ships iptables/ip6tables on the nf_tables
# backend; fail the build if they ever resolve to legacy. util-linux provides
# `unshare --cgroup` (BusyBox lacks the flag) so dockerd-start can scope itself
# under its own cgroup when the container shares the node's cgroup namespace.
# The pin is an Alpine 3.24 package.
RUN apk add --no-cache util-linux-misc=2.42.3-r1 \
    && unshare --version \
    && iptables --version | grep -F '(nf_tables)' \
    && ip6tables --version | grep -F '(nf_tables)'

RUN install -d -m 0755 /opt/issue-agent/bin
COPY --chmod=0755 dockerd-start.sh /opt/issue-agent/bin/dockerd-start
# Started and restarted by dockerd-start; uses the dind image's BusyBox df,
# date and timeout plus its docker CLI, and issue-agent-chown-sweep for every
# filesystem change under the agent-writable checkouts directory.
COPY --chmod=0755 dockerd-janitor.sh /opt/issue-agent/bin/dockerd-janitor
RUN sh -n /opt/issue-agent/bin/dockerd-janitor && command -v docker
COPY --chmod=0755 --from=chown-sweep /out/issue-agent-chown-sweep /opt/issue-agent/bin/issue-agent-chown-sweep
COPY --chmod=0755 dockerd-probe.sh /opt/issue-agent/bin/dockerd-probe
COPY --chmod=0755 native-dri-prepare.sh /opt/issue-agent/bin/native-dri-prepare
COPY --chmod=0755 --from=authz /out/issue-agent-authz /opt/issue-agent/bin/issue-agent-authz

# BuildKit RUN steps never pass through the authorization plugin (they travel
# as /grpc and /session streams), so the daemon's builder entitlements must
# refuse `--allow network.host`, `--allow device` and `security.insecure`.
# Keys: moby docker-v29.9.0 daemon/config/builder.go BuilderEntitlements.
# Fail the build if this dockerd rejects the file.
COPY --chmod=0644 docker-daemon.json /etc/docker/daemon.json
RUN dockerd --validate --config-file=/etc/docker/daemon.json

ENTRYPOINT ["/opt/issue-agent/bin/dockerd-start"]
CMD []
