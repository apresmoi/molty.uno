"""Reject Android native executables and libraries with unaligned ELF loads."""

import struct
import sys
from pathlib import Path

PAGE_SIZE = 16384
ELF_HEADER = struct.Struct("<16sHHIQQQIHHHHHH")
PROGRAM_HEADER = struct.Struct("<IIQQQQQQ")
PT_LOAD = 1


def check(path):
    with path.open("rb") as binary:
        header = ELF_HEADER.unpack(binary.read(ELF_HEADER.size))
        if not header[0].startswith(b"\x7fELF\x02\x01") or header[2] != 183:
            raise ValueError("expected an arm64 ELF")
        program_offset, entry_size, entry_count = header[5], header[9], header[10]
        if entry_size != PROGRAM_HEADER.size:
            raise ValueError("unexpected program header size")
        binary.seek(program_offset)
        loads = 0
        for _ in range(entry_count):
            kind, _, offset, address, _, _, _, alignment = PROGRAM_HEADER.unpack(
                binary.read(entry_size)
            )
            if kind == PT_LOAD:
                loads += 1
                if alignment < PAGE_SIZE or (address - offset) % PAGE_SIZE:
                    raise ValueError("rebuild with 16 KB load segment alignment")
        if not loads:
            raise ValueError("no load segments")


failed = False
for argument in sys.argv[1:]:
    path = Path(argument)
    try:
        check(path)
    except (OSError, ValueError, struct.error) as error:
        print(f"{path.name}: {error}", file=sys.stderr)
        failed = True
sys.exit(int(failed))
