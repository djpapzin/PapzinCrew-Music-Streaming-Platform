import fcntl
import json
import os
from pathlib import Path

import pytest

from tools import evict_audio_cache as eviction


@pytest.fixture(autouse=True)
def private_files(tmp_path):
    previous = os.umask(0o077)
    try:
        for name in ('warm.lock', 'seed.lock'):
            (tmp_path / name).touch()
        yield
    finally:
        os.umask(previous)


@pytest.fixture
def cache(tmp_path, monkeypatch):
    monkeypatch.setenv('AUDIO_CACHE_DIR', str(tmp_path))
    monkeypatch.setenv('AUDIO_CACHE_WARM_ENABLED', '1')
    monkeypatch.setenv('AUDIO_CACHE_MAX_BYTES', '6')
    monkeypatch.setenv('ANONYMOUS_STATS_DIR', str(tmp_path / 'stats'))
    paths = [tmp_path / (c * 64 + '.audio') for c in 'abc']
    for path in paths:
        path.write_bytes(b'123')
    manifest = {str(i): {'sha256': path.stem} for i, path in enumerate(paths, 1)}
    manifest['4'] = manifest['1']
    manifest['5'] = manifest['2']
    (tmp_path / 'manifest.json').write_text(json.dumps(manifest))
    (tmp_path / 'fill-2026-12-16.json').write_text('{"reserved_bytes":123}')
    stats = tmp_path / 'stats/listener'
    stats.mkdir(parents=True)
    for day, ident in enumerate([1, 2, 3, 4], 10):
        (stats / f'2026-12-{day}.json').write_text(json.dumps({'mixes': {ident: {'starts': 1}}}))
    return paths


def test_only_oldest_digest_unprotected_and_all_its_aliases_removed(cache, monkeypatch):
    a, b, c = cache
    calls = []

    def ioctl(fd, op, flags):
        assert os.path.samestat(os.fstat(fd), b.stat())
        if op == eviction.GETFLAGS:
            flags[0] = calls[-1] if calls else eviction.IMMUTABLE | 64
        else:
            calls.append(flags[0])

    monkeypatch.setattr(fcntl, 'ioctl', ioctl)
    eviction.main()
    eviction.main()
    assert calls == [64]
    assert a.exists() and c.exists() and not b.exists()
    assert set(json.loads((a.parent / 'manifest.json').read_text())) == {'1', '3', '4'}
    assert (a.parent / 'fill-2026-12-16.json').read_text() == '{"reserved_bytes":123}'


def test_failed_unlink_restores_protection_and_manifest(cache, monkeypatch):
    a, b, c = cache
    flags_set = []

    def ioctl(fd, op, flags):
        if op == eviction.GETFLAGS:
            flags[0] = flags_set[-1] if flags_set else eviction.IMMUTABLE
        else:
            flags_set.append(flags[0])

    def denied(path):
        raise PermissionError

    monkeypatch.setattr(fcntl, 'ioctl', ioctl)
    monkeypatch.setattr(Path, 'unlink', denied)
    with pytest.raises(PermissionError):
        eviction.main()
    assert flags_set == [0, eviction.IMMUTABLE]
    assert b.exists() and len(json.loads((a.parent / 'manifest.json').read_text())) == 5


def test_busy_file_stops_eviction(cache):
    with cache[1].open('rb') as stream:
        fcntl.flock(stream, fcntl.LOCK_SH)
        with pytest.raises(BlockingIOError):
            eviction.main()
    assert all(p.exists() for p in cache)


@pytest.mark.parametrize('link', ['symlink_to', 'hardlink_to'])
def test_link_rejected_before_removal(cache, link):
    a, b, c = cache
    getattr(a.parent / ('d'*64 + '.audio'), link)(b)
    with pytest.raises(RuntimeError, match='Unexpected'):
        eviction.main()
    assert all(p.exists() for p in cache)


def test_default_cap_overrides_larger_legacy_setting(monkeypatch):
    monkeypatch.delenv('AUDIO_CACHE_MAX_BYTES', raising=False)
    monkeypatch.setenv('AUDIO_CACHE_DISK_BYTES', '12000000000')
    assert eviction.capacity_bytes() == 5_000_000_000
    monkeypatch.setenv('AUDIO_CACHE_MAX_BYTES', '0')
    with pytest.raises(ValueError):
        eviction.capacity_bytes()


def test_multiple_evictions_and_orphan_recovery(cache, monkeypatch):
    a, b, c = cache
    root = a.parent
    monkeypatch.setenv('AUDIO_CACHE_MAX_BYTES', '3')
    (root / ('d'*64 + '.audio')).write_bytes(b'other')
    eviction.main()
    assert list(root.glob('*.audio')) == [a]
    assert set(json.loads((root / 'manifest.json').read_text())) == {'1', '4'}


def test_missing_privilege_leaves_cache_intact(cache, monkeypatch):
    def denied(fd, op, flags):
        if op == eviction.GETFLAGS:
            flags[0] = eviction.IMMUTABLE
        else:
            raise PermissionError

    monkeypatch.setattr(fcntl, 'ioctl', denied)
    with pytest.raises(PermissionError):
        eviction.main()
    assert all(p.exists() for p in cache)
    assert len(json.loads((cache[0].parent / 'manifest.json').read_text())) == 5


@pytest.mark.parametrize('limit,kept', [(6, True), (2, False)])
def test_interrupted_first_seed_without_manifest(tmp_path, limit, kept):
    orphan = tmp_path / ('d' * 64 + '.audio')
    orphan.write_bytes(b'abc')
    eviction.trim(tmp_path, limit, {})
    assert orphan.exists() is kept
    if not kept:
        assert json.loads((tmp_path / 'manifest.json').read_text()) == {}


def test_corrupt_manifest_fails_closed(cache):
    manifest = cache[0].parent / 'manifest.json'
    manifest.write_text('{')
    with pytest.raises(json.JSONDecodeError):
        eviction.main()
    assert all(path.exists() for path in cache)
    assert manifest.read_text() == '{'


@pytest.mark.parametrize('name', ['warm.lock', 'seed.lock', 'manifest.json'])
def test_unsafe_control_file(cache, name):
    path = cache[0].parent / name
    path.chmod(0o640)
    with pytest.raises(RuntimeError):
        eviction.main()
    assert all(p.exists() for p in cache)


def test_silent_clear_failure(cache, monkeypatch):
    def stuck(fd, op, flags):
        flags[0] = eviction.IMMUTABLE

    monkeypatch.setattr(fcntl, 'ioctl', stuck)
    with pytest.raises(RuntimeError, match='flag change'):
        eviction.main()
    assert all(p.exists() for p in cache)
    assert len(json.loads((cache[0].parent / 'manifest.json').read_text())) == 5
