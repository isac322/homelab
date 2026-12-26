#!/usr/bin/env python3
"""Compare every rxtail_observer record with what the fake NIC really did.

usage: check.py <fixed late_ns, or 0 if random> [patched]      (needs both modules loaded)
"""
import struct
import sys

import analyze

DBG = "/sys/kernel/debug/"
KLATE, KLOST, CORRUPT, DELIVERED = 2, 3, 0x40, 0x80


def read(name):
    with open(DBG + name, "rb") as f:
        return f.read()


stats = {}
for row in read("rxtail_observer/stats").decode().splitlines():
    key, _, val = row.partition(": ")
    stats[key] = int(val) if val.isdigit() else val
seen = read("harness/seen")
t_own, t_tail = (struct.unpack(f"<{len(seen)}Q", read("harness/" + n)) for n in ("t_own", "t_tail"))
late_ns = int(sys.argv[1])

with open("/sys/module/r8125/parameters/flen") as f:
    flen = int(f.read())


def skipped(seq):
    """The FCS lies in a cache line that the driver did not sync, so the observer must not look."""
    n = flen or 60 + ((seq * 2654435761 & 0xFFFFFFFF) >> 7) % (1514 - 60 + 1)  # frame_len_of()
    return (n + 3) // 64 != (n - 1) // 64


want = {
    "late": {i for i, s in enumerate(seen) if s & 7 == KLATE and s & CORRUPT},
    "persistent": {i for i, s in enumerate(seen) if s & 7 == KLOST and s & DELIVERED and not skipped(i)},
}
problems = []


def expect(ok, text):
    if not ok:
        problems.append(text)


# Frames that the observer itself reports as not judged: before the first valid FCS,
# interrupted between its two hooks, or watched too briefly because of its time limits.
# A whole old frame looks like a repeat of the previous one. When the VM pauses the fake NIC,
# the new frame can come after the 10 us watch. The observer then counts only the repeat.
unjudged = stats["before_fcs"] + stats["unpaired"] + stats["undecided"] + max(0, stats["repeat"] - stats["late"])
for cls, seqs in want.items():
    expect(0 <= len(seqs) - stats[cls] <= unjudged, f"{cls}: counted {stats[cls]}, really {len(seqs)}")
# Two 30 us waits within 100 ms exceed the limit, which happens to about a quarter of the late tails.
expect(stats["undecided"] <= max(2, 0.4 * sum(map(len, want.values()))) and not stats["skip_busy"], "the time limits cut this run short")
delivered = sum(1 for s in seen if s & DELIVERED)
looked = sum(stats[k] for k in ("frames", "skip_vlan", "skip_fcs_line", "skip_shape", "unpaired"))
expect(looked == delivered, f"saw {looked} frames, the stack got {delivered}")

if not flen and "patched" not in sys.argv:
    missing = sum(1 for i, s in enumerate(seen) if s & DELIVERED and skipped(i)) - stats["skip_fcs_line"]
    expect(0 <= missing <= stats["unpaired"], "skipped the wrong frames")

records = [analyze.explain(r) for r in analyze.records(read("rxtail_observer/events"))]
got = {cls: set() for cls in analyze.CLASSES.values()}
for r in records:
    seq = struct.unpack(">I", r["now"][14:18])[0]
    got[r["cls"]].add(seq)
    if r["cls"] in ("late", "late_fcs"):
        expect(seen[seq] & 7 == KLATE, f"{seq}: {r['cls']}, but its tail was not late")
        # The tail was complete at t_tail, and not before t_own + late_ns. With bad == 0 only
        # the copy was wrong, and that was read some time before t_copy.
        expect(not r["bad"] or t_tail[seq] >= r["t_copy"] + r["bad"], f"{seq}: complete before the last wrong look")
        expect(t_own[seq] + late_ns <= r["t_copy"] + r["good"] + 100, f"{seq}: correct before it was written")
    if r["cls"] == "late":
        expect(r["to_end"], f"{seq}: damage is not at the end")
for cls, seqs in want.items():
    expect(got[cls] <= seqs, f"{cls}: recorded, but not true: {sorted(got[cls] - seqs)[:5]}")
    if stats["records"] < 128:
        expect(len(seqs - got[cls]) <= unjudged, f"{cls}: true, but not recorded: {sorted(seqs - got[cls])[:5]}")
expect(sum(1 for r in records if r.get("is_old") is False) == 0, "damage differs from the old buffer contents")

print("frames {frames} late {late} late_fcs {late_fcs} persistent {persistent} repeat {repeat} not judged {before_fcs}+{unpaired}+{undecided} max_ns {max_ns}".format(**stats),
      f"| compared one by one: {len(records)}")
for p in problems[:8]:
    print("  FAIL", p)
sys.exit(bool(problems))
