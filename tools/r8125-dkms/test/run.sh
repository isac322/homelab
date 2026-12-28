#!/usr/bin/env bash
# Test the driver against a fake NIC. harness.c: the RX path with injected late and lost
# frame tails (#385), and that every receive mode accepts multicast. rings.c: open, link changes,
# resets, the TX queues, timestamps, short frames, DMA addresses, polling, suspend, removal and
# the interrupts of other chips.
# Run as root in a throwaway arm64 VM (at least 4 CPUs, kernel headers for the running
# kernel, ethtool; for rings.c CONFIG_NET_POLL_CONTROLLER and CONFIG_BQL, as Debian has).
# It loads a test module. NEVER run it on rock5bp.
#
# Usage: run.sh <patched r8125 source tree, as left by build.sh in $BUILD_DIR/src/r8125> [case ...]
# Without a case it runs them all. The names are the labels below.
set -euo pipefail
virt=$(systemd-detect-virt --vm) && [ -n "$virt" ] && [ "$virt" != none ] || { echo "run.sh: only in a VM" >&2; exit 1; }
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
tree=$1; shift
only=" $* " ran=0 fail=0
modprobe -a ptp mdio 2>/dev/null || true

# selected <case>
selected() { [ "$only" = "  " ] || [[ $only == *" $1 "* ]]; }
# build <harness>: the driver with that harness, once
build() {
  local d=$work/$1 k
  ran=$((ran + 1)) ko=$d/src/r8125.ko
  [ ! -d "$d" ] || return 0
  mkdir "$d"
  cp -R "$tree/." "$d"
  mv "$d/src/r8125_n.c" "$d/src/r8125_real.c"
  cp "$here/$1.c" "$d/src/r8125_n.c"
  # rings.c includes this file too, or its macros would not reach it.
  [ "$1" != rings ] || { mv "$d/src/r8125_ptp.c" "$d/src/r8125_ptp_real.c"; : > "$d/src/r8125_ptp.c"; }
  k=$(uname -r)
  make -C "$d" KVER="$k" BSRC="/lib/modules/$k" KCFLAGS=-Wno-error modules > "$d/build.log" 2>&1 || { tail -30 "$d/build.log"; exit 1; }
}

# t <label> <expected corrupt: 0, some or late> <counter that must be above 0, or -> <class that must be dropped, or -> <module parameters>
# late: 0, but when the VM pauses the fake NIC, a tail can come after the last retry. The driver must count it.
t() {
  local label=$1 want=$2 counter=$3 drop=$4 out line stats n=1 bad c key problems=""; shift 4
  local -A v
  selected "$label" || return 0
  build harness
  dmesg -C
  insmod "$ko" label="$label" "$@"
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
if selected fcs-check-3; then
  build harness
  insmod "$ko" rx_fcs_check=2 frames=10; rmmod r8125; dmesg -C
  if insmod "$ko" rx_fcs_check=3 frames=10 2>/dev/null; then
    rmmod r8125; echo "FAIL fcs-check-3: rx_fcs_check=3 accepted"; fail=1
  elif ! grep -q "invalid for parameter .rx_fcs_check" <<<"$(dmesg)"; then
    echo "FAIL fcs-check-3: $(dmesg | tail -1)"; fail=1
  else
    echo "ok   fcs-check-3: rx_fcs_check=3 rejected"
  fi
fi

# The cases count every frame, and fq_codel drops frames that wait too long.
qdisc=$(sysctl -n net.core.default_qdisc)
trap 'sysctl -qw net.core.default_qdisc="$qdisc"; rm -rf "$work"' EXIT
sysctl -qw net.core.default_qdisc=pfifo_fast
# What each case checks is written above its function in rings.c.
for c in L1 L2 L3 L4a L4b L4c L5 L6 L6b L7 L8 L9 L10 L11 L12 L13 L14 T1 T2 T3 T4 T5 T6 P1 P2 P3 \
  E1 E2 E3 E4 E5 E5b E6 E6b E7 E8 C1 C2 C3 C4 D1 D2a D2b W1 W2 W3 W4 W5 M1 I1 I2 I3 I4 I5a I5b I6a I6b \
  L13x I1x I2x I3x I4x I6x F1 F2 F3 F4 F5 S1 S2 S3 S3b S3c S4a S4b S5 S5b B1 B1b B1c B2 B3 O1 O1b O2a O2b O3 \
  N1a N1b N1c N1c1 N1d N1e N2 N2b N2c N3a N3ax N3b N3bx N4 N4b N4x N5 N5b N5x M2 M2b M2c M2d M2e M3 M3b M3c; do
  selected "$c" || continue
  build rings
  # Or a WARN_ONCE of the kernel would show in one case per boot only.
  [ ! -w /sys/kernel/debug/clear_warn_once ] || echo 1 > /sys/kernel/debug/clear_warn_once
  dmesg -C
  insmod "$ko" test="$c"
  out=$(dmesg)
  line=$(sed -n "s/.*rings\[$c\]: //p" <<<"$out")
  # "BUG! Tx Ring" is a message of the driver. T2 provokes it.
  [ "$c" = T2 ] || ! grep -q 'BUG! Tx Ring' <<<"$out" || line="FAIL xmit with a full ring; ${line#FAIL }"
  ! grep -qE 'BUG[ :]|Oops|WARNING:|corruption' <<<"$out" || line="FAIL kernel-log ${line#FAIL }"
  if [[ $line == ok* ]]; then echo "ok   $c${line#ok}"; else echo "FAIL $c: ${line#FAIL }"; fail=1; fi
  grep -o 'the kernel lost the run of qdisc.*' <<<"$out" || true
  rmmod r8125 || { echo "run.sh: reboot the VM" >&2; exit 1; }
done
[ $# = 0 ] || [ $ran = $# ] || { echo "run.sh: not all of these are cases: $*" >&2; exit 1; }
exit $fail
