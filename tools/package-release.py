#!/usr/bin/env python3
"""Create the same runtime-only ZIP for the Web Store and GitHub Release."""
import argparse
import json
import re
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parent.parent


def build(output):
    manifest = json.loads((ROOT / 'manifest.json').read_text(encoding='utf-8'))
    files = {ROOT / name for name in ['manifest.json', 'LICENSE', 'Privacy.md', 'assets/icon.png']}
    for pattern in ['_locales/*/messages.json', 'js/*.js', 'html/*.html', 'assets/*.css']:
        files.update(ROOT.glob(pattern))
    for file in files:
        if file.is_symlink() or file.resolve() != file or not file.is_file():
            raise ValueError(f'Not a runtime file: {file.name}')
        if file.suffix in {'.html', '.css'}:
            text = file.read_text(encoding='utf-8')
            refs = re.findall(r'''(?:src=["']|href=["']|url\(["']?)([^\s"'#)]+)''', text)
            for ref in refs:
                if ':' not in ref and (file.parent / ref).resolve() not in files:
                    raise ValueError(f'Missing reference: {file.name} → {ref}')
    for name in [manifest['background']['service_worker'], manifest['options_ui']['page'],
                 manifest['action']['default_popup'], manifest['action']['default_icon'], *manifest['icons'].values()]:
        if ROOT / name not in files:
            raise ValueError(f'Missing manifest file: {name}')
    output.mkdir(parents=True, exist_ok=True)
    target = output / f"ProxySwitch-v{manifest['version']}.zip"
    with ZipFile(target, 'x', compression=ZIP_DEFLATED) as bundle:
        for file in sorted(files):
            entry = ZipInfo(file.relative_to(ROOT).as_posix(), date_time=(1980, 1, 1, 0, 0, 0))
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            bundle.writestr(entry, file.read_bytes(), compress_type=ZIP_DEFLATED, compresslevel=9)
    with ZipFile(target) as bundle:
        if bundle.testzip() or len(bundle.namelist()) != len(files):
            raise ValueError('Archive verification failed')
    print(f'{target}: {len(files)} files, {target.stat().st_size} bytes')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path, help='New ZIP destination directory (never overwrite an existing package)')
    build(parser.parse_args().output)
