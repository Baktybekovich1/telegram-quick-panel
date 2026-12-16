#!/usr/bin/env python3
"""Compile po/*.po into extension/locale/<lang>/LC_MESSAGES/<domain>.mo.

A tiny msgfmt replacement so building needs no gettext package. Supports the
subset of the .po format this project uses (msgid/msgstr, no plurals/contexts).
"""
import ast
import pathlib
import struct
import sys

DOMAIN = 'telegram-quick-panel'
ROOT = pathlib.Path(__file__).resolve().parent.parent


def parse_po(path):
    entries, msgid, msgstr, current = {}, None, None, None

    def flush():
        if msgid is not None and msgstr:
            entries[msgid] = msgstr

    for line in path.read_text(encoding='utf-8').splitlines():
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        if line.startswith('msgid '):
            flush()
            msgid, msgstr, current = ast.literal_eval(line[6:]), None, 'id'
        elif line.startswith('msgstr '):
            msgstr, current = ast.literal_eval(line[7:]), 'str'
        elif line.startswith('"'):
            part = ast.literal_eval(line)
            if current == 'id':
                msgid += part
            else:
                msgstr += part
        else:
            sys.exit(f'{path}: unsupported line: {line}')
    flush()
    return entries


def write_mo(entries, path):
    keys = sorted(entries)
    ids = [k.encode() for k in keys]
    strs = [entries[k].encode() for k in keys]
    n = len(keys)
    header = 7 * 4
    ids_table = header
    strs_table = ids_table + n * 8
    data = strs_table + n * 8
    offsets, blob = [], b''
    for s in ids + strs:
        offsets.append((len(s), data + len(blob)))
        blob += s + b'\0'
    out = struct.pack('<7I', 0x950412de, 0, n, ids_table, strs_table, 0, 0)
    for length, off in offsets:
        out += struct.pack('<2I', length, off)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(out + blob)


for po in sorted((ROOT / 'po').glob('*.po')):
    mo = ROOT / 'extension' / 'locale' / po.stem / 'LC_MESSAGES' / f'{DOMAIN}.mo'
    entries = parse_po(po)
    write_mo(entries, mo)
    print(f'{po.name}: {len(entries) - ("" in entries)} strings -> {mo.relative_to(ROOT)}')
