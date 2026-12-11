# rock5bp kernel (Radxa rk2410 + homelab config)

rock5bp (ROCK 5B+) runs Radxa's vendor kernel, which does not build the
NVMe over Fabrics target or the LIO target modules rock5bp needs. This build
produces the same packages Radxa OS ships, with one config fragment added:
[`homelab.config`](homelab.config).

The source and packaging are Radxa's own: the
[`radxa-pkg/linux-rk2410`](https://github.com/radxa-pkg/linux-rk2410) release
tag pins the `radxa/kernel` commit as its `src` submodule and carries the
Debian packaging Radxa publishes to its apt repository. `build.sh` checks out
that tag, merges `homelab.config` after Radxa's fragments
(`rockchip_linux_defconfig rk3588_linux.config radxa.config radxa_custom.config`),
sets the package version and runs `dpkg-buildpackage -b` with Radxa's
`debian/rules`.

## Versions

| Item | Example |
|---|---|
| Radxa release | `6.1.84-10` |
| Package version | `6.1.84-10+isac.1` |
| Kernel release (`uname -r`) | `6.1.84-10+isac.1-rk2410` |
| GitHub release tag | `radxa-kernel-rk2410-6.1.84-10-isac.1` |

`+isac.<rev>` ranks above the official `6.1.84-10` and below the next Radxa
release. `<rev>` is printed by [`revision.sh`](revision.sh): the number of
commits that changed `Dockerfile`, `build.sh` or `homelab.config`. It needs
full git history; set `RADXA_REV` to override it.

## Automation

The [`radxa-kernel-rk2410`](../../.github/workflows/radxa-kernel-rk2410.yaml)
workflow runs weekly and on pushes that change this directory. It resolves
the latest `radxa-pkg/linux-rk2410` release and the build revision, and
builds only if no GitHub release exists for that tag. A new Radxa release or
a change to the build inputs therefore produces exactly one new release;
otherwise the run ends after the check job. `workflow_dispatch` with
`force=true` rebuilds the current tag.

Each release carries the kernel image and headers packages and the ROCK 5B+
metapackages (`linux-image-rock-5b-plus`, `linux-headers-rock-5b-plus`).

## Manual build

```bash
bash tools/radxa-kernel-rk2410/build.sh                       # latest Radxa release
RADXA_VERSION=6.1.84-10 bash tools/radxa-kernel-rk2410/build.sh
# → out/*.deb
```

Requires `docker`, `git` and `curl`. arm64 hosts build natively. amd64 hosts
use Radxa's cross toolchain, which runs arm64 host tools and needs qemu-user
binfmt registered on the docker host.

## Install on rock5bp

The kernel release changes with every build, so a new kernel installs next
to the running one and the previous kernel stays available. U-Boot's
extlinux menu (`zz-u-boot-menu`) makes the newest kernel the default.

Before rebooting, the out-of-tree `nvmet-tcp` DKMS module must be built and
installed for the new kernel (see `### NVMe/TCP DKMS` in the repository
README). Without it the NVMe/TCP target is unavailable after the reboot.

```bash
TAG=radxa-kernel-rk2410-<radxa-version>-isac.<rev>
WORK=$(mktemp -d) && cd "$WORK"
curl -fsSL "https://api.github.com/repos/isac322/homelab/releases/tags/$TAG" \
  | grep -o '"browser_download_url": *"[^"]*\.deb"' | cut -d'"' -f4 \
  | xargs -n1 curl -fsSLO

sudo apt-get install ./linux-image-*-rk2410_*_arm64.deb ./linux-headers-*-rk2410_*_arm64.deb \
  ./linux-image-rock-5b-plus_*_all.deb ./linux-headers-rock-5b-plus_*_all.deb

# Keep apt from replacing the metapackages with Radxa's next official
# release, which lacks homelab.config.
sudo apt-mark hold linux-image-rock-5b-plus linux-headers-rock-5b-plus
```
