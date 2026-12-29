# ODROID-N2+ kernel (n2p1, n2p2)

n2p1 and n2p2 run Hardkernel's kernel from `ppa.linuxfactory.or.kr`. Every
kernel there is built with `CONFIG_DEBUG_INFO_NONE=y`, so none has BTF, and
the PPA's build script is not public. This build therefore takes the same
inputs the PPA kernel uses and changes the config and the parts named below:

| Input | Source |
|---|---|
| Kernel tree | [`tobetter/linux`](https://github.com/tobetter/linux) `odroid-6.18.y` (Hardkernel's tree behind the PPA), with the newest 6.18 stable release merged in the way Hardkernel merges stable tags into that branch |
| Fix | [`kernel-patches`](../kernel-patches), which all homelab kernel builds share: arm64 could lose the run of a qdisc and delay frames (#663) |
| Config | the PPA kernel's own `/boot/config-6.18.0-odroid-arm64`, with [`homelab.config`](homelab.config) merged over it |
| Device tree | Hardkernel's `meson64_odroidn2_plus.dts`, with [`homelab-n2plus-opp.dtsi`](homelab-n2plus-opp.dtsi) included at its end |
| Packaging | the kernel's `make bindeb-pkg`, kernel release `6.18.0-odroid-arm64` |

6.18 is a longterm series (EOL Dec 2028) and Hardkernel keeps merging its
stable releases into `odroid-6.18.y`; the PPA publishes it for its trixie and
resolute suites only, not for noble, which the nodes run. A stable merge that
conflicts fails the build instead of publishing a release.

The kernel release name matches the PPA's, so flash-kernel
(`Kernel-Flavors: arm64` for `Hardkernel ODROID-N2Plus`) regenerates
`/boot/boot.scr` for it, and boot.scr loads `vmlinuz-<release>`,
`initrd.img-<release>` and `dtbs/<release>/amlogic/meson64_odroidn2_plus.dtb`
as it does for the PPA kernel. The package version
`<stable>-<odroid commit time>+isacbtf.<rev>` ranks above the PPA's
`<stable>-<build time>~<suite>`; the install procedure holds the packages so
apt does not replace them.

The PPA's `mali-bifrost-dkms` (r51, last released 2024-09) does not build
for 6.12 or later kernels (its module already fails to load on the 6.12 PPA
kernel), and a DKMS build failure aborts the kernel package's postinst. The
install procedure removes it together with the `libmali` packages that
depend on it.

In 6.18 Hardkernel rebased the N2+ device tree on mainline's. Compared with
the 6.12 PPA kernel its CPU operating points stop at 1.8 GHz on the A53
cluster (6.12: 2.016 GHz) and 2.208 GHz on the A73 cluster (6.12: 2.4 GHz),
at the same regulator range (0.68–1.04 V), and it has no `pwm-fan` node; the
`gpio-fan` node, which n2p1's fan uses, is still there.
`homelab-n2plus-opp.dtsi` adds the four missing operating points back with
the 6.12 voltages, so the packaged device tree needs no overlay or
`config.ini` change. The A73 cluster still runs at 2.208 GHz at most while
`/etc/default/cpufrequtils` sets `MAX_SPEED="2208MHZ"`, as it does on both
nodes.

## Automation

The [`odroid-kernel`](../../.github/workflows/odroid-kernel.yaml) workflow
runs daily. [`resolve.sh`](resolve.sh) prints the newest 6.18 release from
kernel.org and the `odroid-6.18.y` head with its commit time; the release tag
`odroid-kernel-<stable>-<odroid commit time>-isacbtf.<rev>` is built from
them and [`revision.sh`](revision.sh) (the number of commits that changed a
build input). If that release exists the run stops; otherwise it builds
natively on `ubuntu-24.04-arm`, checks the config, module BTF and the N2+
device tree, and publishes the image and headers packages. The release notes
carry the install and recovery commands.

## Manual build

```bash
bash tools/odroid-kernel/build.sh   # arm64 host with docker; → out/*.deb
```

The builder image is Ubuntu noble, so the host programs in the headers
package run on the nodes for DKMS.
