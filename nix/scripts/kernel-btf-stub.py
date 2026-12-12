#!/usr/bin/env python3
"""Write a minimal vmlinux BTF stub for kernels built without CONFIG_DEBUG_INFO_BTF.

Cilium >= 1.20.2 guards BPF helpers with CO-RE checks of the form
bpf_core_enum_value_exists(enum bpf_func_id, BPF_FUNC_x). cilium/ebpf resolves
them against /sys/kernel/btf/vmlinux and, when that is absent, against a BTF
file at /lib/modules/<release>/vmlinux-<release>. The stub carries only
enum bpf_func_id, parsed from the UAPI linux/bpf.h of that exact kernel's
headers, which is all those checks read. It does not give the kernel verifier
any BTF.
"""

import argparse
import os
import re
import struct
import sys
import tempfile
from pathlib import Path

BTF_MAGIC = 0xEB9F
BTF_VERSION = 1
BTF_KIND_ENUM = 6
HEADER_LEN = 24
MODULES = Path("/lib/modules")

# 6.2+: "#define ___BPF_FUNC_MAPPER(FN, ctx...) FN(unspec, 0, ##ctx) ..."
#       (its __BPF_FUNC_MAPPER(FN) wrapper only re-expands this one)
# 6.1:  "#define __BPF_FUNC_MAPPER(FN) FN(unspec), ..."
MAPPERS = (
    re.compile(r"^#define ___BPF_FUNC_MAPPER\(FN, ctx\.\.\.\)"),
    re.compile(r"^#define __BPF_FUNC_MAPPER\(FN\)"),
)
ENTRY = re.compile(r"FN\(\s*(\w+)\s*(?:,\s*(\d+)\s*)?(?:,\s*##ctx\s*)?\)")


def stub_path(release):
    return MODULES / release / f"vmlinux-{release}"


def find_header(release):
    for link in ("build", "source"):
        header = MODULES / release / link / "include/uapi/linux/bpf.h"
        if header.is_file():
            return header
    return None


def mapper_body(lines):
    for mapper in MAPPERS:
        for start, line in enumerate(lines):
            head = mapper.match(line)
            if head is None:
                continue
            body = [line[head.end() :]]
            for cont in lines[start + 1 :]:
                if not body[-1].rstrip().endswith("\\"):
                    break
                body.append(cont)
            return "\n".join(body)
    raise ValueError("no BPF_FUNC mapper macro")


def parse_helpers(text):
    entries = ENTRY.findall(mapper_body(text.splitlines()))
    if not entries:
        raise ValueError("empty BPF_FUNC mapper macro")
    explicit = [value for _, value in entries if value]
    if explicit and len(explicit) != len(entries):
        raise ValueError("BPF_FUNC mapper mixes explicit and implicit ids")
    helpers = [(name, int(value) if value else index) for index, (name, value) in enumerate(entries)]
    if [value for _, value in helpers] != list(range(len(helpers))) or helpers[0][0] != "unspec":
        raise ValueError("BPF_FUNC ids are not 0..N-1 starting at unspec")
    return helpers


def encode(helpers):
    strings = bytearray(b"\0")

    def name_off(name):
        off = len(strings)
        strings.extend(name.encode() + b"\0")
        return off

    members = [(f"BPF_FUNC_{name}", value) for name, value in helpers]
    members.append(("__BPF_FUNC_MAX_ID", len(helpers)))
    types = bytearray(struct.pack("<III", name_off("bpf_func_id"), BTF_KIND_ENUM << 24 | len(members), 4))
    for name, value in members:
        types += struct.pack("<Ii", name_off(name), value)
    header = struct.pack(
        "<HBBIIIII", BTF_MAGIC, BTF_VERSION, 0, HEADER_LEN, 0, len(types), len(types), len(strings)
    )
    return header + types + strings


def write_atomic(path, data):
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.chmod(tmp, 0o644)
        os.replace(tmp, path)
    except BaseException:
        os.unlink(tmp)
        raise


def has_kernel_btf(release):
    """Kernels that carry their own BTF need no stub."""
    if release == os.uname().release and Path("/sys/kernel/btf/vmlinux").exists():
        return True
    config = Path("/boot") / f"config-{release}"
    return config.is_file() and "\nCONFIG_DEBUG_INFO_BTF=y\n" in config.read_text()


def ensure(release, required):
    target = stub_path(release)
    if has_kernel_btf(release):
        print(f"kernel-btf-stub: {release}: kernel has BTF, no stub needed")
        return 0
    if not (MODULES / release).is_dir():
        print(f"kernel-btf-stub: {release}: no {MODULES / release}", file=sys.stderr)
        return 1 if required else 0
    header = find_header(release)
    if header is None:
        print(f"kernel-btf-stub: {release}: headers with uapi linux/bpf.h not installed", file=sys.stderr)
        return 1 if required else 0
    helpers = parse_helpers(header.read_text())
    data = encode(helpers)
    if target.is_file() and target.read_bytes() == data:
        print(f"kernel-btf-stub: {release}: {target} up to date ({len(helpers)} helpers)")
        return 0
    write_atomic(target, data)
    print(f"kernel-btf-stub: {release}: wrote {target} ({len(helpers)} helpers from {header})")
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="cmd", required=True)
    ens = sub.add_parser("ensure", help="write the stub for a kernel release")
    ens.add_argument("release", nargs="?", default=os.uname().release)
    ens.add_argument(
        "--required",
        action="store_true",
        help="fail when headers are missing (default: warn, for package hooks)",
    )
    rm = sub.add_parser("remove", help="delete the stub of a removed kernel release")
    rm.add_argument("release")
    dump = sub.add_parser("encode", help="encode a bpf.h to raw BTF on stdout")
    dump.add_argument("header", type=Path)
    args = parser.parse_args()

    if args.cmd == "ensure":
        return ensure(args.release, args.required)
    if args.cmd == "remove":
        stub_path(args.release).unlink(missing_ok=True)
        return 0
    sys.stdout.buffer.write(encode(parse_helpers(args.header.read_text())))
    return 0


if __name__ == "__main__":
    sys.exit(main())
