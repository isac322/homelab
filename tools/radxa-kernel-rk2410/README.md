# rock5bp kernel (Radxa rk2410 + homelab config)

rock5bp (ROCK 5B+) runs Radxa's vendor kernel, which does not build the
NVMe over Fabrics target, native NVMe multipath (`CONFIG_NVME_MULTIPATH=y`),
or the LIO target modules rock5bp needs, nor the kernel/module BTF and socket
destruction (`INET_DIAG_DESTROY`) Cilium uses. Native NVMe multipath lets
`ctrl_loss_tmo` requeue I/O across transient NVMe/TCP reconnects instead of
failing XFS with `-EIO` (#635).
This build produces the same packages Radxa OS ships, with three changes:

* [`homelab.config`](homelab.config) is merged after Radxa's config
  fragments. Its BTF options build the kernel with DWARF so pahole (from
  `dwarves` in the builder) can generate BTF. Modules are installed with
  `INSTALL_MOD_STRIP=1`, which drops the DWARF and keeps `.BTF`; the CI
  sanity check requires the packaged `nvmet-tcp.ko` to have `.BTF` and no
  `.debug_info`.
* The NVMe/TCP target transport `drivers/nvme/target/tcp.c` is replaced by
  the Linux stable release pinned in `build.sh` (`NVMET_TCP_RELEASE`,
  verified against kernel.org's tarball sha256) plus the local backports in
  [`nvmet-tcp/`](nvmet-tcp), applied in `series` order. Any patch that does
  not apply fails the build.
* The fix in [`kernel-patches`](../kernel-patches), which all homelab kernel
  builds share, is applied: arm64 could lose the run of a qdisc and delay
  frames (#663).

The transport replacement carries fixes the 6.1.84 vendor tree lacks:
stable fixes up to the pinned release (including the allocation-failure
crash fix `5572a55a6f83`) and mainline v6.19 fixes no 6.1 stable branch has.
`nvmet-tcp-use-kvcalloc-for-commands-array` is upstream `5c8d134f0155`, which
avoids the order-6 `kcalloc` failure behind `NVME_SC_INTERNAL` connect errors
on fragmented memory (#359). The others are `44aef3b85075`/`6fe240bc0d97`
(modparam validation), `bbacf79201a1` (`spin_lock_bh` for `state_lock`),
`07a29b134ce8` (`install_queue()` lock cycle) and `2fa8961d3a6a`
(`listen_data_ready()` hang). The transport is compiled inside the kernel
tree against the vendor's own `nvmet.h`, so no out-of-tree module or ABI
check is needed.

The source and packaging are Radxa's own: the
[`radxa-pkg/linux-rk2410`](https://github.com/radxa-pkg/linux-rk2410) release
tag pins the `radxa/kernel` commit as its `src` submodule and carries the
Debian packaging Radxa publishes to its apt repository. `build.sh` checks out
that tag, replaces the transport, merges `homelab.config` after Radxa's
fragments (`rockchip_linux_defconfig rk3588_linux.config radxa.config
radxa_custom.config`), sets the package version and runs
`dpkg-buildpackage -b` with Radxa's `debian/rules`.

## Versions

| Item | Example |
|---|---|
| Radxa release | `6.1.84-10` |
| Package version | `6.1.84-10+isac.1` |
| Kernel release (`uname -r`) | `6.1.84-10+isac.1-rk2410` |
| GitHub release tag | `radxa-kernel-rk2410-6.1.84-10-isac.1` |
| nvmet-tcp transport | Linux `6.1.186` + `nvmet-tcp/series` |

`+isac.<rev>` ranks above the official `6.1.84-10` and below the next Radxa
release. `<rev>` is printed by [`revision.sh`](revision.sh): the number of
commits that changed `Dockerfile`, `build.sh`, `homelab.config`,
`nvmet-tcp/`, or the patches and `apply.sh` in `kernel-patches`. It needs full
git history; set `RADXA_REV` to override it.

## Automation

The [`radxa-kernel-rk2410`](../../.github/workflows/radxa-kernel-rk2410.yaml)
workflow runs weekly and on pushes that change this directory or
`kernel-patches`. It resolves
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

The kernel ships `nvmet-tcp`. Remove the former out-of-tree package
`nvmet-tcp-target-dkms` if it is installed: DKMS installs its module under
`updates/`, which takes precedence over the in-kernel module.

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

# After reboot: the in-kernel transport is loaded.
modinfo -n nvmet-tcp    # → /lib/modules/<release>/kernel/drivers/nvme/target/nvmet-tcp.ko.xz
```

## Out-of-tree modules

rock5bp builds two modules with DKMS, for every installed kernel. Both are
built in this repository from upstream, because Radxa's repository and
Debian bookworm ship older or different versions:

| Module | Package | Workflow |
|---|---|---|
| `zfs` | OpenZFS userland, libraries and `openzfs-zfs-dkms`, from the highest OpenZFS release with OpenZFS's `make native-deb-utils` ([`tools/openzfs-deb`](../openzfs-deb/build.sh)) | [`openzfs-deb`](../../.github/workflows/openzfs-deb.yaml) |
| `r8125` (eth0) | `r8125-dkms` (Radxa's package name), from the head commit of [`ewaldc/realtek-r8125-dkms`](https://github.com/ewaldc/realtek-r8125-dkms), ewaldc's rewrite of the Realtek driver, plus the fixes in [`patches/`](../r8125-dkms/patches) ([`tools/r8125-dkms`](../r8125-dkms/build.sh)) | [`r8125-dkms`](../../.github/workflows/r8125-dkms.yaml) |

Each workflow runs daily, builds only for a new upstream release or commit
or a change to its build, and before publishing builds the module for the
newest `radxa-kernel-rk2410` release with [`dkms-check.sh`](dkms-check.sh).
In the other direction, every run of the kernel workflow builds the newest
released package of both modules for its kernel release (job
`dkms-compat`), so a new kernel that breaks one fails in CI. The release
notes carry the install commands.
