#!/usr/bin/env bash
# Test the driver's RX path with injected late and lost frame tails (#385), and that
# every receive mode accepts multicast.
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
# t <label> <expected corrupt: 0, some or late> <counter that must be above 0, or -> <class that must be dropped, or -> <module parameters>
# late: 0, but when the VM pauses the fake NIC, a tail can come after the last retry. The driver must count it.
t() {
  local label=$1 want=$2 counter=$3 drop=$4 out line stats n=1 bad c key problems=""; shift 4
  local -A v
  dmesg -C
  insmod "$work/src/r8125.ko" label="$label" "$@"
  out=$(dmesg); stats=$(ethtool -S fake0)
  rmmod r8125
  line=$(grep "harness\[$label\]: frames=" <<<"$out")
  # "injected late=1 ... | not delivered: normal=0 late=0 ..." becomes v[injected_late], v[missing_late]
  for key in $(sed -e 's/.*harness[^:]*: //' -e 's/injected \(.*\) | not delivered: \([^|]*\)/\n\1\n\2\n/' <<<"$line" |
    awk 'NR == 2 { p = "injected_" } NR == 3 { p = "missing_" } NR == 4 { p = "" } { for (i = 1; i <= NF; i++) if ($i ~ /=[0-9]+$/) print p $i }'); do
    v[${key%%=*}]=${key#*=}
  done
  bad=$(awk '$1 == "rx_fcs_bad:" { print $2 }' <<<"$stats")
  [ "$counter" = - ] || n=$(awk -v c="$counter:" '$1 == c { print $2 }' <<<"$stats")
  [ "$n" -gt 0 ] || problems+=" $counter=0"
  if [ "$want" = some ]; then
    [ "${v[CORRUPT]}" -gt 0 ] || problems+=" no-damage"
  elif [ "${v[CORRUPT]}" -gt 0 ] && { [ "$want" = 0 ] || [ "${v[CORRUPT]}" -gt 3 ] || [ "${v[CORRUPT]}" -gt "$bad" ]; }; then
    problems+=" corrupt=${v[CORRUPT]}(rx_fcs_bad=$bad)"
  fi
  for c in badlen csum_trusted corrupt_vlan whole_old missing_normal; do
    [ "${v[$c]}" = 0 ] || problems+=" $c=${v[$c]}"
  done
  for c in late lost vlan runt; do
    [ "$c" = "$drop" ] && n=${v[injected_$c]} || n=0
    [ "${v[missing_$c]}" = "$n" ] || problems+=" missing_$c=${v[missing_$c]}(want $n)"
  done
  ! grep -qE 'BUG|Oops|WARNING' <<<"$out" || problems+=" kernel-log"
  [ "$(grep -c 'rx mode .*: multicast on' <<<"$out")" = 3 ] || problems+=" multicast-off:$(sed -n 's/.*rx mode \(.*\): multicast off/\1/p' <<<"$out" | xargs)"
  if [ -z "$problems" ]; then echo "ok   $label: corrupt=${v[CORRUPT]} rx_fcs_bad=$bad"; else echo "FAIL $label:$problems"; fail=1; fi
}
late="late_ppm=20000 gap_ns=4000 frames=200000"
lost="lost_ppm=20000 gap_ns=4000 frames=100000"
# shellcheck disable=SC2086
{
  t clean 0 rx_fcs_seen - frames=300000
  t late-off some - - rx_fcs_check=0 $late                 # control: the injected damage is real
  t late-32 late rx_tail_late - $late
  t late-64 late rx_tail_late - $late gran=64 late_ns=3000
  t late-full-size late rx_tail_late - $late flen=1514 late_ns=10000
  t lost-count some rx_fcs_bad - $lost
  t lost-drop 0 rx_fcs_bad lost rx_fcs_check=2 $lost
  t no-fcs 0 rx_fcs_bad - rx_fcs_check=2 nofcs=1 frames=50000 # must not cut the link
  t vlan 0 rx_fcs_unchecked - rx_fcs_check=2 vlan_ppm=100000 frames=100000
  t runt 0 - runt rx_fcs_check=2 runt_ppm=50000 frames=100000
  t rxall 0 rx_fcs_unchecked - rx_fcs_check=2 rxall=1 frames=100000
}
if insmod "$work/src/r8125.ko" rx_fcs_check=3 frames=10 2>/dev/null; then
  rmmod r8125; echo "FAIL rx_fcs_check=3 accepted"; fail=1
else
  echo "ok   rx_fcs_check=3 rejected"
fi
exit $fail
