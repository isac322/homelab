#!/usr/bin/env bash
# Test rxtail_observer against the real r8125 RX path and a fake NIC.
# Run as root in a throwaway arm64 VM (at least 4 CPUs, kernel headers, python3).
# NEVER run it on rock5bp: it loads the fake NIC and stresses load and unload.
#
# Usage: test.sh <deployed r8125 source tree> [<tree with patches/0003>]
#    or: PREBUILT=<directory with observer.ko, orig.ko and patched.ko> test.sh
set -euo pipefail
virt=$(systemd-detect-virt --vm) && [ -n "$virt" ] && [ "$virt" != none ] || { echo "test.sh: only in a VM" >&2; exit 1; }
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d)
k=$(uname -r)
dbg=/sys/kernel/debug
fail=0
unload() { rmmod rxtail_observer 2>/dev/null || true; rmmod r8125 2>/dev/null || true; }
trap 'unload; rm -rf "$work"' EXIT
ok() { echo "ok   $*"; }
bad() { echo "FAIL $*"; fail=1; }

build() { # <name> <tree>
  mkdir "$work/$1" && cp -R "$2/." "$work/$1"
  mv "$work/$1/src/r8125_n.c" "$work/$1/src/r8125_real.c"
  cp "$here/../test/harness.c" "$work/$1/src/r8125_n.c"
  make -C "$work/$1" KVER="$k" BSRC="/lib/modules/$k" KCFLAGS=-Wno-error modules > "$work/$1.log" 2>&1 || { tail -20 "$work/$1.log"; exit 1; }
  cp "$work/$1/src/r8125.ko" "$work/$1.ko"
}
if [ -n "${PREBUILT-}" ]; then
  cp "$PREBUILT"/*.ko "$work"
else
  mkdir "$work/obs" && cp "$here"/{rxtail_observer.c,Makefile} "$work/obs"
  make -C "$work/obs" > "$work/obs.log" 2>&1 || { tail -20 "$work/obs.log"; exit 1; }
  cp "$work/obs/rxtail_observer.ko" "$work/observer.ko"
  build orig "$1"
  [ $# -lt 2 ] || build patched "$2"
fi
obs="$work/observer.ko"
modprobe -a ptp mdio 2>/dev/null || true
dmesg -C

nic() { # <variant> <parameters>; SCALE=n runs n times slower with 1/n of the frames
  local p args=() scale=${SCALE:-1}
  for p in "${@:2}"; do
    case $p in
      gap_ns=*) p=gap_ns=$((${p#*=} * scale)) ;;
      frames=*) p=frames=$((${p#*=} / scale)) ;;
    esac
    args+=("$p")
  done
  insmod "$work/$1.ko" gate=1 "${args[@]}"
}
go() { echo 1 > /sys/module/r8125/parameters/go; }
finish() { while [ "$(cat /sys/module/r8125/parameters/done)" != Y ]; do sleep 0.2; done; }
stat() { awk -v k="$1:" '$1 == k { print $2 }' "$dbg/rxtail_observer/stats"; }

# accuracy <label> <fixed late_ns or 0> <variant> <harness parameters>
accuracy() {
  local label=$1 late=$2 variant=$3 out; shift 3
  nic "$variant" "$@"
  insmod "$obs" ifname=fake0 max_busy_pct=50
  go; finish
  if out=$(PYTHONPATH=$here python3 "$here/check.py" "$late" "$variant"); then ok "$label: $out"; else bad "$label: $out"; fi
  python3 "$here/analyze.py" > "$work/$label.txt"
  unload
}
# Few enough events to keep every record and to stay within the time limits
few="late_ppm=800 frames=100000 gap_ns=6000"
slow="frames=50000 gap_ns=200000"
many="late_ppm=20000 frames=50000 gap_ns=100000"
# shellcheck disable=SC2086
{
  accuracy clean 0 orig frames=300000 gap_ns=4000
  accuracy clean-2-queues 0 orig frames=200000 gap_ns=6000 queues=2
  for g in 16 32 64; do
    accuracy "late-1us-${g}B" 1000 orig $few late_ns=1000 gran=$g
  done
  accuracy late-300ns 300 orig $few late_ns=300
  accuracy late-3us 3000 orig $few late_ns=3000
  accuracy late-30us 30000 orig $slow late_ppm=1000 late_ns=30000
  accuracy late-full-size 1000 orig $few late_ns=1000 flen=1514
  accuracy whole-frame-late 2000 orig $slow late_ppm=1600 late_ns=2000 flen=60 gran=64
  accuracy late-random-time 0 orig $slow late_ppm=1000 late_ns=20000 late_rand=1
  accuracy late-many 1000 orig $many late_ns=1000
  accuracy late-many-2-queues 1000 orig $many late_ns=1000 queues=2
  accuracy lost 0 orig frames=100000 gap_ns=100000 lost_ppm=200
  accuracy mixed 2000 orig frames=100000 gap_ns=60000 queues=2 late_ppm=300 late_ns=2000 lost_ppm=60 vlan_ppm=5000
  [ ! -e "$work/patched.ko" ] || accuracy patched-driver 1000 patched $few late_ns=1000
}

# explains <label of an earlier run> <text that analyze.py must print>
explains() { if grep -qF -- "$2" "$work/$1.txt"; then ok "$1 is explained: $2"; else bad "$1: no '$2'"; cat "$work/$1.txt"; fi; }
explains late-full-size "damaged bytes: 1504-1513 of 1514"
explains late-full-size "smallest trailing block that holds the damage: 16"
explains late-full-size "bytes in the first damaged 64-byte line of the copy: new and old"
explains late-1us-64B "damage equals what was last seen in this buffer: True"
explains late-1us-64B "bytes in the first damaged 64-byte line of the copy: old"
explains late-1us-64B "a stale CPU cache"
explains lost "Reading again for that long did not help"
explains clean "records: 0"

# The TCP checksum verdict, on made-up packets
if PYTHONPATH=$here python3 - <<'P'
import struct
from analyze import tcp_checksum
seg = bytearray(struct.pack(">HHIIBBHHH", 1, 2, 3, 4, 0x50, 16, 5, 0, 0) + bytes(range(1, 101)))
ip = struct.pack(">BBHHHBBH4s4s", 0x45, 0, 20 + len(seg), 7, 0x4000, 64, 6, 0, b"\x0a\0\0\1", b"\x0a\0\0\2")
words = lambda b: sum(struct.unpack(f">{len(b) // 2}H", b))
seg[16:18] = struct.pack(">H", 0xFFFF - words(ip[12:20] + struct.pack(">HH", 6, len(seg)) + seg) % 0xFFFF)
good = bytes(12) + b"\x08\0" + ip + bytes(seg)
wrong = good[:-1] + b"\xff"
swapped = good[:-4] + good[-2:] + good[-4:-2]
assert [tcp_checksum(f) for f in (good, wrong, swapped, good + b"padding", bytes(60))] == [True, False, True, True, None]
P
then ok "TCP checksum verdict"; else bad "TCP checksum verdict"; fi

# Link loss: the observer must keep its hands off the buffers.
nic orig frames=150000 gap_ns=20000 lost_ppm=100000
insmod "$obs" ifname=fake0 max_busy_pct=50 && go; sleep 0.5
ip link set fake0 carrier off; sleep 0.2; a=$(stat frames); sleep 0.5; b=$(stat frames)
ip link set fake0 carrier on; sleep 0.5; c=$(stat frames); finish
if [ "$a" -gt 0 ] && [ "$a" = "$b" ] && [ "$c" -gt "$b" ]; then ok "link loss: stops at $a, goes on to $c"; else bad "link loss: $a $b $c"; fi
unload

# No usable FCS: it must stop by itself and record nothing.
nic orig nofcs=1 frames=20000 gap_ns=6000
insmod "$obs" ifname=fake0 && go && finish && sleep 0.5
if grep -q '^state: the NIC stores no valid FCS' "$dbg/rxtail_observer/stats" && [ "$(stat records)" = 0 ]; then ok no-fcs; else bad no-fcs; fi
unload

# Too many frames, then too many lost tails: the time limits must hold.
nic orig frames=2000000
insmod "$obs" ifname=fake0 max_busy_pct=2 && go && finish
f=$(stat frames) s=$(stat skip_busy)
if [ "$s" -gt 0 ] && [ "$f" -gt 0 ] && [ "$(stat late)" = 0 ] && [ "$(stat persistent)" = 0 ]; then ok "overload: checked $f, skipped $s"; else bad "overload: checked $f, skipped $s"; fi
unload
nic orig lost_ppm=500000 frames=200000 gap_ns=2000
insmod "$obs" ifname=fake0 && go && finish
if [ "$(stat undecided)" -gt 0 ] && [ "$(stat max_ns)" -lt 1000000 ]; then ok "storm of lost tails: longest look $(stat max_ns) ns, undecided $(stat undecided)"; else bad "storm: $(cat $dbg/rxtail_observer/stats)"; fi
unload

# Wrong use
nic orig frames=1000
for p in "" ifname=nosuch0 ifname=lo "ifname=fake0 max_busy_pct=90" "ifname=fake0 seconds=0"; do
  # shellcheck disable=SC2086
  if insmod "$obs" $p 2>/dev/null; then bad "accepted '$p'"; rmmod rxtail_observer; else ok "refused '$p'"; fi
done
insmod "$obs" ifname=fake0 seconds=1; sleep 2
if grep -q '^state: time limit reached' $dbg/rxtail_observer/stats; then ok "stops at the time limit"; else bad "time limit"; fi
rmmod rxtail_observer
unload

# Load and unload under traffic, with readers
nic orig late_ppm=20000 late_ns=2000 frames=4000000 gap_ns=8000 queues=2; go
( while [ -e /sys/module/r8125 ]; do cat $dbg/rxtail_observer/* > /dev/null 2>&1 || true; done ) & reader=$!
n=0
while [ "$(cat /sys/module/r8125/parameters/done)" != Y ] && [ $n -lt 200 ]; do
  insmod "$obs" ifname=fake0
  until rmmod rxtail_observer 2>/dev/null; do :; done
  n=$((n + 1))
done
# The interface goes away while the observer is loaded.
insmod "$obs" ifname=fake0; rmmod r8125; sleep 0.5
if grep -q '^state: the interface was removed' $dbg/rxtail_observer/stats; then ok "interface removed under load, after $n load cycles"; else bad "interface removal"; fi
unload; kill $reader 2>/dev/null || true; wait 2>/dev/null || true

# Debug kernels report misaligned accesses in their own code from boot on.
if dmesg | grep -E 'BUG|Oops|WARNING|KASAN|UBSAN|DMA-API|lockdep|stall' | grep -v 'UBSAN: misaligned-access in [a-z./]*/'; then bad "kernel log"; else ok "kernel log is clean"; fi
exit $fail
