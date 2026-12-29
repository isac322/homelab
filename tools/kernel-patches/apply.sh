#!/usr/bin/env bash
# Apply the kernel fixes that all homelab kernel builds carry.
#
#   apply.sh <kernel tree>
#
# The builds follow their upstream trees on a schedule. When a tree gets a
# barrier of its own at this place, the patch no longer applies and is skipped
# with a warning, so the build goes on. A patch that does not apply to a tree
# without the barrier fails the build.
set -euo pipefail

tree=${1:?usage: apply.sh <kernel tree>}
patch=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/0001-net-order-the-clear-of-qdisc-sched-before-qdisc-run.patch

# A barrier between the clear of SCHED and the qdisc_run() that follows it.
has_barrier() {
  awk '
    /clear_bit\(__QDISC_STATE_SCHED, &q->state\);/ { cleared = 1; barrier = 0 }
    cleared && /smp_mb(__after_atomic)?\(\);/ { barrier = 1 }
    cleared && /qdisc_run\(q\);/ { found = barrier; cleared = 0 }
    END { exit !found }
  ' "$tree/net/core/dev.c"
}

if has_barrier; then
  echo "::warning::${patch##*/} skipped: net_tx_action() has a barrier already." \
    "If it is only for qdiscs with a lock, pfifo_fast stays unfixed: rework the patch." \
    "Delete the patch only when no kernel build needs it."
  exit 0
fi
patch -d "$tree" -p1 --forward --batch --fuzz=0 --no-backup-if-mismatch < "$patch"
has_barrier || { echo "apply.sh: no barrier in net_tx_action()" >&2; exit 1; }
