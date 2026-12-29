#!/usr/bin/env bash
# Does net_tx_action() of the running kernel lose the run of a qdisc (#663)?
#
#   run.sh [seconds per qdisc]    KO=<qrace.ko> takes a module built elsewhere
#
# Two CPUs meet millions of times where a qdisc is scheduled again while its
# softirq clears __QDISC_STATE_SCHED. A lost run leaves a frame in a qdisc that
# nobody runs. qrace.c describes the race.
#
# Exit status: 0 no lost run, 1 a lost run or a kernel warning, 2 not tested.
#
# Run it as root in a scratch arm64 VM with 4 CPUs or more that uses the
# host's CPU (KVM, HVF). NEVER run it on a node: it loads a test module and
# keeps three CPUs busy.
#
# A pass counts only on a CPU where the unpatched kernel fails. x86 does not
# reorder the clear and the reads after it, and a pass under TCG proves nothing.
# On an Apple M3 (HVF) the unpatched 6.1 kernel lost at least 6 runs with each
# qdisc in each of 300 tries of one second.
#
# Before the patch in this directory is deleted for an upstream fix, run this
# on one host in turns: the kernel without any fix must fail for all four
# qdiscs, and the kernel with only the upstream fix must pass for all four. A
# fix for qdiscs with a lock only still fails for pfifo_fast. The pacing timer of
# fq (qdisc_watchdog_schedule_range_ns()) is not tested: check by reading that
# the upstream fix covers it too.
set -Eeuo pipefail
trap 'echo "run.sh: not tested" >&2; exit 2' ERR
die() { echo "run.sh: $*" >&2; exit 2; }

secs=${1:-10}
virt=$(systemd-detect-virt --vm || true)
[ -n "$virt" ] && [ "$virt" != none ] || die "only in a VM"
[ "$(uname -m)" = aarch64 ] || die "only arm64 shows the reordering"
[ "$(nproc)" -ge 4 ] || die "needs 4 CPUs"

work=$(mktemp -d)
old=$(sysctl net.core.default_qdisc net.core.dev_weight net.core.dev_weight_tx_bias | sed 's/ = /=/')
# shellcheck disable=SC2086
trap 'sysctl -qw $old; rm -rf "$work"' EXIT

if [ -z "${KO:-}" ]; then
  here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  cp "$here/qrace.c" "$here/Kbuild" "$work"
  make -C "/lib/modules/$(uname -r)/build" M="$work" modules > "$work/log" 2>&1 ||
    { tail -30 "$work/log" >&2; die "cannot build qrace.ko"; }
  KO=$work/qrace.ko
fi

fail=0 untested=0
sysctl -qw net.core.dev_weight=1 net.core.dev_weight_tx_bias=1
for qdisc in pfifo_fast fq fq_codel pfifo; do
  sysctl -qw net.core.default_qdisc="$qdisc"
  # Or a WARN_ONCE of the kernel would show for one qdisc per boot only.
  [ ! -w /sys/kernel/debug/clear_warn_once ] || echo 1 > /sys/kernel/debug/clear_warn_once
  dmesg -C
  insmod "$KO" secs="$secs" 2> "$work/insmod" || true   # it never stays loaded
  out=$(dmesg)
  line=$(sed -n "s/.*qrace: qdisc=$qdisc rounds=/rounds=/p" <<<"$out")
  [ -n "$line" ] || { cat "$work/insmod" >&2; die "no result for $qdisc"; }
  declare -A v=()
  for kv in $line; do v[${kv%%=*}]=${kv#*=}; done
  if grep -E 'BUG[ :]|Oops|WARNING:|Call trace|stall' <<<"$out"; then
    echo "FAIL $qdisc: kernel warning, $line"; fail=1
  elif [ "${v[lost]}" -gt 0 ]; then
    echo "FAIL $qdisc: $line"; fail=1
  # One CPU always won, or too few rounds: the unpatched kernel lost at least
  # one run per 100000 rounds, so 500000 rounds without a loss are a result.
  elif [ "${v[stuck]}" != 0 ] || [ "${v[errors]}" -gt 0 ] || [ "${v[rounds]}" -lt 500000 ] ||
    [ $((v[by_a] * 4)) -lt "${v[rounds]}" ] || [ $((v[by_b] * 4)) -lt "${v[rounds]}" ]; then
    echo "UNTESTED $qdisc: $line"; untested=1
  else
    echo "ok $qdisc: $line"
  fi
done
[ "$fail" = 0 ] || exit 1
[ "$untested" = 0 ] || exit 2
