#!/usr/bin/env python3
"""Explain what rxtail_observer recorded (homelab#385).

usage: analyze.py [events-file]     default: /sys/kernel/debug/rxtail_observer/events

Prints facts and counts, never packet contents.
"""
import struct
import sys
from collections import Counter

MAXF, LINE = 1536, 64
HEAD = struct.Struct("<IIQQQIIIIIIIIII")  # struct rec in rxtail_observer.c
SIZE = HEAD.size + 3 * MAXF
CLASSES = {1: "late", 2: "late_fcs", 3: "persistent", 4: "undecided"}


def records(blob):
    for at in range(0, len(blob) - SIZE + 1, SIZE):
        f = HEAD.unpack_from(blob, at)
        if not f[0]:
            continue
        r = dict(zip(("cls", "real_ns", "dma", "t_copy", "cpu", "len", "gap", "look1", "bad",
                      "good", "samples", "prev_len", "tail_ok", "pad"), f[1:]))
        r["cls"] = CLASSES.get(r["cls"], "?")
        at += HEAD.size
        r["copy"], r["now"], r["prev"] = (blob[at + i * MAXF:at + (i + 1) * MAXF] for i in range(3))
        yield r


def tcp_checksum(frame):
    """Does the TCP checksum of this frame match? None if it is not one whole IPv4/TCP packet."""
    ip = frame[14:]
    if frame[12:14] != b"\x08\x00" or len(ip) < 40 or ip[0] >> 4 != 4 or ip[9] != 6:
        return None
    head, total = (ip[0] & 15) * 4, struct.unpack(">H", ip[2:4])[0]
    fragment = struct.unpack(">H", ip[6:8])[0] & 0x3FFF
    if head < 20 or fragment or total > len(ip) or total < head + 20:
        return None
    segment = ip[head:total]
    data = ip[12:20] + struct.pack(">HH", 6, len(segment)) + segment + b"\0" * (len(segment) % 2)
    return sum(struct.unpack(f">{len(data) // 2}H", data)) % 0xFFFF == 0


def explain(r):
    """Add what follows from the bytes of one record."""
    n, copy, now, prev = r["len"], r["copy"][:r["len"]], r["now"], r["prev"][:r["prev_len"]]
    if r["cls"] == "late":
        # `now` has a valid FCS, so every difference is damage.
        bad = [i for i in range(n) if copy[i] != now[i]]
    elif r["cls"] == "persistent":
        # The right frame is unknown. Guess that the end which equals the old bytes is the damage.
        i = n if len(prev) >= n else 0
        while i and copy[i - 1] == prev[i - 1]:
            i -= 1
        bad = list(range(i, n)) if 0 < i <= n - 4 else []
    else:
        bad = []
    if r["cls"] == "late":
        r["tcp"] = {True: "valid", False: "wrong", None: "not checked"}[tcp_checksum(copy)]
    if not bad:
        return r
    first, last = bad[0], bad[-1]
    r.update(first=first, last=last, to_end=last >= n - 4)
    r["block"] = next((b for b in (16, 32, 64, 128, 256) if first >= (n + 4 - 1) // b * b), "larger")
    if len(prev) > last:
        r["is_old"] = copy[first:last + 1] == prev[first:last + 1]
    # What the copy holds in the first damaged cache line, where new and old bytes differ
    line = first // LINE * LINE
    end = min(line + LINE, n)
    if r["cls"] == "late" and len(prev) >= end:
        kinds = {"new" if copy[i] == now[i] else "old" if copy[i] == prev[i] else "other"
                 for i in range(line, end) if not copy[i] == now[i] == prev[i]}
        r["line"] = " and ".join(sorted(kinds))
    return r


def show(title, counter):
    print(f"  {title}: " + ", ".join(f"{k} x{v}" for k, v in counter.most_common(8)))


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else "/sys/kernel/debug/rxtail_observer/events"
    with open(path, "rb") as f:
        rs = [explain(r) for r in records(f.read())]
    print(f"records: {len(rs)}")
    by = {cls: [r for r in rs if r["cls"] == cls] for cls in CLASSES.values()}
    for cls, some in by.items():
        if not some:
            continue
        print(f"{cls}: {len(some)}")
        show("cpu", Counter(r["cpu"] for r in some))
        show("frame length", Counter(r["len"] for r in some))
        if cls in ("late", "late_fcs"):
            ub = sorted(r["good"] for r in some)
            print(f"  first full look with a valid FCS (ns after the copy): min {ub[0]}, median {ub[len(ub) // 2]}, max {ub[-1]}")
            early = sorted(r["look1"] for r in some if r["tail_ok"])
            if early:
                print(f"  tail already right at the first look: {len(early)} of {len(some)}, {early[0]}-{early[-1]} ns after the copy")
            print(f"  a later look was still wrong: {sum(r['bad'] > 0 for r in some)} of {len(some)}")
        hurt = [r for r in some if "first" in r]
        if hurt:
            show("damaged bytes" + (" (guessed)" if cls == "persistent" else ""),
                 Counter(f"{r['first']}-{r['last']} of {r['len']}" for r in hurt))
            show("smallest trailing block that holds the damage", Counter(r["block"] for r in hurt))
            show("damage equals what was last seen in this buffer", Counter(r.get("is_old", "unknown") for r in hurt))
        if cls == "late":
            show("bytes in the first damaged 64-byte line of the copy", Counter(r.get("line", "unknown") for r in hurt))
            show("TCP checksum of the damaged copy", Counter(r["tcp"] for r in some))

    print("\nwhat this shows:")
    if by["late"]:
        print(f"- {len(by['late'])} times, a later read of the same buffer differed from the driver's copy and had a valid FCS.")
        both = sum(r.get("line") == "new and old" for r in by["late"])
        only = sum(r.get("line") == "old" for r in by["late"])
        if both:
            print(f"- In {both} copies, one cache line held bytes of the new frame next to bytes last seen in this buffer."
                  " That speaks against a line that the CPU had merely failed to invalidate.")
        if only:
            print(f"- In {only} copies, the damaged cache line held only bytes last seen in this buffer. A late write and"
                  " a stale CPU cache line both look like that.")
    if by["persistent"]:
        print(f"- {len(by['persistent'])} frames had no valid FCS for 50 us. Reading again for that long did not help.")
    if by["undecided"]:
        print(f"- {len(by['undecided'])} frames could not be watched long enough.")
    if not rs:
        print("- Nothing was recorded. Check state, frames, skip_*, repeat_unwatched and before_fcs in stats before"
              " taking that as no bad frames.")
    print("- Not shown here: whether the NIC or the SoC is the cause, and what the observer itself changed in timing.")


if __name__ == "__main__":
    main()
