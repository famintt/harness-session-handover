"""Build and verify deterministic, dependency-free platform distributions."""
from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import tarfile
import time
import zipfile

ROOT = Path(__file__).resolve().parents[1]
VERSION = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))['version']
DIST = ROOT / 'dist'
# Fixed timestamps allow local and CI builds to produce identical bytes.
EPOCH = int(os.environ.get('SOURCE_DATE_EPOCH', '1796688000'))


def payload(platform: str) -> dict[str, bytes]:
    source = ROOT / 'platforms' / platform
    result = {}
    for file in sorted(source.rglob('*')):
        relative = file.relative_to(source)
        if file.is_symlink():
            raise ValueError(f'Symlinks are not release inputs: {file}')
        if not file.is_file() or any(part in {'tests', 'node_modules', '__pycache__', '.git', 'work', 'dist', 'archive'} for part in relative.parts):
            continue
        if file.suffix in {'.log', '.pyc'} or file.name.startswith('.env'):
            raise ValueError(f'Unexpected private/build file: {file}')
        result[relative.as_posix()] = file.read_bytes()
    for name in ['LICENSE', 'CHANGELOG.md']:
        result[name] = (ROOT / name).read_bytes()
    return dict(sorted(result.items()))


def archive_name(platform: str) -> str:
    if platform == 'dsh':
        return f'harness-session-handover-dsh-{VERSION}.tgz'
    return f'harness-session-handover-{platform}-{VERSION}.zip'


def write_archive(platform: str, entries: dict[str, bytes]) -> None:
    destination = DIST / archive_name(platform)
    prefix = 'package/' if platform == 'dsh' else 'harness-session-handover/'
    if platform == 'dsh':
        with destination.open('wb') as raw:
            with gzip.GzipFile(filename='', mode='wb', fileobj=raw, mtime=EPOCH, compresslevel=9) as compressed:
                with tarfile.open(fileobj=compressed, mode='w', format=tarfile.USTAR_FORMAT) as archive:
                    for name, data in entries.items():
                        item = tarfile.TarInfo(prefix + name)
                        item.size = len(data)
                        item.mtime = EPOCH
                        item.mode = 0o755 if name.startswith('bin/') else 0o644
                        archive.addfile(item, io.BytesIO(data))
    else:
        with zipfile.ZipFile(destination, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
            for name, data in entries.items():
                item = zipfile.ZipInfo(prefix + name, time.gmtime(EPOCH)[:6])
                item.create_system = 3
                item.external_attr = (0o100755 if name.startswith('bin/') else 0o100644) << 16
                archive.writestr(item, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)


def read_archive(platform: str) -> dict[str, bytes]:
    source = DIST / archive_name(platform)
    prefix = 'package/' if platform == 'dsh' else 'harness-session-handover/'
    if platform == 'dsh':
        with tarfile.open(source, 'r:gz') as archive:
            members = archive.getmembers()
            assert all(item.isfile() and item.name.startswith(prefix) for item in members)
            assert len({item.name for item in members}) == len(members), 'Duplicate archive paths'
            return {item.name[len(prefix):]: archive.extractfile(item).read() for item in members}
    with zipfile.ZipFile(source) as archive:
        assert archive.testzip() is None, 'ZIP CRC failure'
        names = archive.namelist()
        assert all(name.startswith(prefix) for name in names)
        assert len(set(names)) == len(names), 'Duplicate archive paths'
        return {name[len(prefix):]: archive.read(name) for name in names}


def verify() -> None:
    for platform in ['codex', 'claude-code', 'dsh']:
        expected = payload(platform)
        actual = read_archive(platform)
        if expected != actual:
            raise ValueError(f'{platform}: archive does not match source')
        print(f'Verified {archive_name(platform)}: {len(actual)} files match source byte for byte')
    sums = (DIST / 'SHA256SUMS.txt').read_text(encoding='utf-8').splitlines()
    expected_names = {archive_name(platform) for platform in ['codex', 'claude-code', 'dsh']}
    assert len(sums) == len(expected_names)
    for line in sums:
        digest, name = line.split('  ', 1)
        assert name in expected_names
        expected_names.remove(name)
        assert hashlib.sha256((DIST / name).read_bytes()).hexdigest() == digest, name


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--verify', action='store_true', help='Verify existing archives without rebuilding')
    args = parser.parse_args()
    if not args.verify:
        DIST.mkdir(exist_ok=True)
        for platform in ['codex', 'claude-code', 'dsh']:
            write_archive(platform, payload(platform))
        lines = []
        for name in sorted(archive_name(platform) for platform in ['codex', 'claude-code', 'dsh']):
            lines.append(f'{hashlib.sha256((DIST / name).read_bytes()).hexdigest()}  {name}\n')
        (DIST / 'SHA256SUMS.txt').write_text(''.join(lines), encoding='utf-8', newline='\n')
    verify()


if __name__ == '__main__':
    main()
