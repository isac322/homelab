#!/usr/bin/env bash
# Test the driver's RX path with injected late and lost frame tails (#385).
# Run as root in a throwaway arm64 VM (at least 4 CPUs, kernel headers for the running
# kernel, ethtool). It loads a test module. NEVER run it on rock5bp.
#
# Usage: run.sh <patched r8125 source tree, as left by build.sh in $BUILD_DIR/src/r8125>
set -euo pipefail
virt=$(systemd-detect-virt --vm) && [ -n "$virt" ] && [ "$virt" != none ] || { echo "run.sh: only in a VM" >&2; exit 1; }
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
cp -R "$1/." "$work"
mv "$work/src/r8125_n.c" "$work/src/r8125_real.c"
cp "$here/harness.c" "$work/src/r8125_n.c"
k=$(uname -r)
make -C "$work" KVER="$k" BSRC="/lib/modules/$k" KCFLAGS=-Wno-error modules > "$work/build.log" 2>&1 || { tail -30 "$work/build.log"; exit 1; }
modprobe -a ptp mdio 2>/dev/null || true

fail=0
# t <label> <expected corrupt: 0 or some> <counter that must be above 0, or -> <module parameters>
t() {
  local label=$1 want=$2 counter=$3 out corrupt normal got n=1; shift 3
  dmesg -C
  insmod "$work/src/r8125.ko" label="$label" "$@"
  out=$(dmesg)
  [ "$counter" = - ] || n=$(ethtool -S fake0 | awk -v c="$counter:" '$1 == c { print $2 }')
  rmmod r8125
  corrupt=$(sed -n 's/.*CORRUPT=\([0-9]*\).*/\1/p' <<<"$out")
  normal=$(sed -n 's/.*not delivered: normal=\([0-9]*\).*/\1/p' <<<"$out")
  [ "$corrupt" -gt 0 ] && got=some || got=0
  if [ "$got" = "$want" ] && [ "$normal" = 0 ] && [ "$n" -gt 0 ] && ! grep -qE 'BUG|Oops|WARNING' <<<"$out"; then
    echo "ok   $label: corrupt=$corrupt $counter=$n"
  else
    echo "FAIL $label: corrupt=$corrupt (want $want) intact frames missing=$normal $counter=$n"; fail=1
  fi
}
late="late_ppm=20000 gap_ns=4000 frames=200000"
lost="lost_ppm=20000 gap_ns=4000 frames=100000"
# shellcheck disable=SC2086
{
  t clean 0 rx_fcs_seen frames=300000
  t late-off some - rx_fcs_check=0 $late                   # control: the injected damage is real
  t late-32 0 rx_tail_late $late
  t late-64 0 rx_tail_late $late gran=64 late_ns=3000
  t late-full-size 0 rx_tail_late $late flen=1514 late_ns=10000
  t lost-count some rx_fcs_bad $lost
  t lost-drop 0 rx_fcs_bad rx_fcs_check=2 $lost
  t no-fcs 0 rx_fcs_bad rx_fcs_check=2 nofcs=1 frames=50000 # must not cut the link
  t vlan 0 rx_fcs_unchecked rx_fcs_check=2 vlan_ppm=100000 frames=100000
  t runt 0 - rx_fcs_check=2 runt_ppm=50000 frames=100000
  t rxall 0 rx_fcs_unchecked rx_fcs_check=2 rxall=1 frames=100000
}
if insmod "$work/src/r8125.ko" rx_fcs_check=3 frames=10 2>/dev/null; then
  rmmod r8125; echo "FAIL rx_fcs_check=3 accepted"; fail=1
else
  echo "ok   rx_fcs_check=3 rejected"
fi
exit $fail
