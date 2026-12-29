#!/usr/bin/env bash
# Test ../apply.sh on small made-up trees. Needs no kernel source, no network
# and no VM. APPLY=<apply.sh> tests another copy.
set -euo pipefail

apply=${APPLY:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../apply.sh}
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
fail=0

# tree <name> [barrier in the DEACTIVATED branch] [barrier before qdisc_run()] [unlock]
tree() {
  mkdir -p "$work/$1/net/core"
  cat > "$work/$1/net/core/dev.c" <<END
static void net_tx_action(void)
{
			smp_mb__before_atomic();

			if (!(q->flags & TCQ_F_NOLOCK)) {
				root_lock = qdisc_lock(q);
				spin_lock(root_lock);
			} else if (unlikely(test_bit(__QDISC_STATE_DEACTIVATED,
						     &q->state))) {
				clear_bit(__QDISC_STATE_SCHED, &q->state);${2:+
				$2}
				continue;
			}

			clear_bit(__QDISC_STATE_SCHED, &q->state);${3:+
			$3}
			qdisc_run(q);
			${4:-if (root_lock)
				spin_unlock(root_lock);}
}
END
}

# t <label> <tree> <patched, skipped or failed>
t() {
  local dev=$work/$2/net/core/dev.c out rc=0 got=failed before=""
  [ ! -e "$dev" ] || before=$(<"$dev")
  out=$("$apply" "$work/$2" 2>&1) || rc=$?
  if [ "$rc" = 0 ] && [[ $out == *::warning::*skipped* ]] && [ "$(<"$dev")" = "$before" ]; then
    got=skipped
  elif [ "$rc" = 0 ] && [[ $out != *::warning::* ]] &&
    grep -B1 '^			qdisc_run(q);' "$dev" | grep -q '^			smp_mb__after_atomic();'; then
    got=patched
  elif [ "$rc" = 0 ]; then
    got="exit 0, but neither patched nor skipped"
  fi
  if [ "$got" = "$3" ]; then echo "ok $1: $got"
  else echo "FAIL $1: $got, want $3: $out"; fail=1; fi
}

tree plain
t "no barrier" plain patched
t "second run" plain skipped
tree upstream "" "if (root_lock)
				smp_mb__after_atomic();"
t "pending upstream form" upstream skipped
tree bare "" "smp_mb();"
t "bare smp_mb()" bare skipped
tree context "" "" "qdisc_unlock(q);"
t "changed context" context failed
tree deactivated "smp_mb__after_atomic();"
t "barrier in the DEACTIVATED branch only" deactivated patched
tree both "smp_mb__after_atomic();" "" "qdisc_unlock(q);"
t "the same with changed context" both failed
tree second "" "" "if (root_lock)
				spin_unlock(root_lock);
			clear_bit(__QDISC_STATE_SCHED, &q->state);
			qdisc_run(q);"
t "a second run without a barrier" second failed
mkdir "$work/empty"
t "no dev.c" empty failed
exit $fail
