import fcntl
import importlib.util
import json
import os
from pathlib import Path

import pytest

DEPLOY = Path(__file__).resolve().parents[2] / 'deploy/cache'
spec = importlib.util.spec_from_file_location('protector', DEPLOY / 'protect-cache.py')
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)
OWNER = os.geteuid(), os.getegid()
LEDGER = 'fill-2020-01-01.json'


def put(path, data):
    path.write_text(json.dumps(data))
    path.chmod(0o600)


@pytest.fixture
def state(tmp_path, monkeypatch):
    cache, backup = tmp_path / 'cache', tmp_path / 'backup'
    cache.mkdir()
    backup.mkdir()
    monkeypatch.setattr(p, 'ROOT', OWNER)
    put(cache / 'manifest.json', {})
    put(cache / LEDGER, {'reserved_bytes': 8})
    c, b = [os.open(d, os.O_DIRECTORY) for d in (cache, backup)]
    try:
        yield cache, backup, lambda audit=False: p.run(c, b, OWNER, audit, not audit and not (backup / "bootstrap-v1.json").exists())
    finally:
        os.close(c)
        os.close(b)


def test_backup_and_audit(state):
    cache, backup, run = state
    run()
    assert len(list(cache.glob('*.lock'))) == 3
    assert run(True)['reservations'] == {LEDGER: 8}
    put(cache / LEDGER, {'reserved_bytes': 7})
    with pytest.raises(RuntimeError):
        run()
    assert json.loads((backup / LEDGER).read_text())['reserved_bytes'] == 8


@pytest.mark.parametrize('bad', ['symlink', 'hardlink', 'mode', 'fifo', 'directory'])
def test_reject_unsafe_lock(state, bad):
    cache, _, run = state
    path = cache / 'seed.lock'
    target = cache / 'untouched'
    put(target, {})
    if bad == 'symlink':
        path.symlink_to(target)
    elif bad == 'hardlink':
        os.link(target, path)
    elif bad == 'mode':
        path.touch()
        path.chmod(0o640)
    elif bad == 'fifo':
        os.mkfifo(path)
    else:
        path.mkdir()
    with pytest.raises(RuntimeError):
        run()
    assert target.read_text() == '{}'


def test_random_temp_collision(state, monkeypatch):
    cache, backup, run = state
    monkeypatch.setattr(p.secrets, 'token_hex', lambda n: 'collision')
    target = cache / LEDGER
    (backup / '.backup-collision').symlink_to(target)
    with pytest.raises(FileExistsError):
        run()
    assert json.loads(target.read_text()) == {'reserved_bytes': 8}


@pytest.mark.parametrize('race', ['symlink', 'reservation'])
def test_no_clobber_restore(state, monkeypatch, race):
    cache, backup, run = state
    run()
    path = cache / LEDGER
    path.unlink()
    target = backup / LEDGER
    (cache / (LEDGER + '.restore-tmp')).symlink_to(target)
    sync = os.fsync

    def interrupt(fd):
        sync(fd)
        if os.fstat(fd).st_nlink == 0:
            if race == 'symlink':
                path.symlink_to(target)
            else:
                put(path, {'reserved_bytes': 19})

    monkeypatch.setattr(os, 'fsync', interrupt)
    with pytest.raises(OSError):
        run()
    assert json.loads(target.read_text())['reserved_bytes'] == 8
    assert path.is_symlink() if race == 'symlink' else json.loads(path.read_text())['reserved_bytes'] == 19


def test_readback_required(state, monkeypatch):
    cache, backup, run = state
    put(cache / ('a' * 64 + '.audio'), {})
    monkeypatch.setattr(fcntl, 'ioctl', lambda fd, op, flags: flags.__setitem__(0, 0))
    with pytest.raises(RuntimeError):
        run()
    assert not (backup / 'protection-status.json').exists()


def test_unit_boundaries():
    evict = (DEPLOY / 'papzincrew-cache-evict.service').read_text()
    plan = (DEPLOY / 'papzincrew-cache-plan.service').read_text()
    warm = (DEPLOY / '10-cache.conf').read_text()
    assert 'backend.env' not in evict and 'StateDirectory=' not in evict
    assert 'TemporaryFileSystem=/var/lib:ro' in evict and 'PrivateNetwork=yes' in evict
    assert 'AmbientCapabilities=CAP_LINUX_IMMUTABLE' in evict
    assert 'CAP_' not in warm + plan
    assert 'mkdir /var/lib/papzincrew/audio-cache/.running' in plan
    assert 'ExecStartPost=/usr/bin/rmdir /var/lib/papzincrew/audio-cache/.running' in warm


@pytest.mark.parametrize('status,size,ok', [(200, 1024, False), (206, 1023, False), (206, 1024, True)])
def test_final_range(monkeypatch, status, size, ok):
    import runpy
    headers = runpy.run_path(str(DEPLOY / 'probe.py'))['headers']
    response = (f'HTTP/2 307\r\n\r\nHTTP/2 {status}\r\nContent-Type: audio/mp4\r\n'
                f'Content-Range: bytes 0-1023/1234\r\n\r\n{size}').encode()
    monkeypatch.setitem(headers.__globals__, 'curl', lambda *args: response)
    if ok:
        headers('fixture', False)
    else:
        with pytest.raises(RuntimeError):
            headers('fixture', False)


def test_partial_rollback_refuses_foreign_file(tmp_path, monkeypatch):
    import runpy
    apply = runpy.run_path(str(DEPLOY / 'rollout.py'))['apply']
    env = apply.__globals__
    monkeypatch.setitem(env, 'R', tmp_path)
    new = tmp_path / 'new'
    monkeypatch.setitem(env, 'GROUPS', {'chain': [new, tmp_path / 'missing']})
    (tmp_path / 'retired').mkdir()
    new.write_text('expected')
    put(tmp_path / 'inventory', {'new': [None, env['fingerprint'](new), new.stat().st_ino],
                                 'missing': [None, [], 0]})
    new.write_text('foreign')
    with pytest.raises(RuntimeError):
        apply('chain', True)
    assert new.read_text() == 'foreign'
    new.write_text('expected')
    monkeypatch.setattr(os, 'sync', lambda: None)
    apply('chain', True)
    apply('chain', True)
    assert (tmp_path / 'retired/new').read_text() == 'expected'


@pytest.mark.parametrize('policy', ['yes', 'no'])
def test_global_download_disable_fails_approved_policy(monkeypatch, policy):
    import runpy
    probe = runpy.run_path(str(DEPLOY / 'probe.py'))['probe']
    version = 'a' * 24
    row = {'id': 1, 'availability': 'public', 'allow_downloads': policy,
           'cached_audio_url': '/tracks/1/cached/' + version}
    items = iter([{'database': {'reachable': True}}, {'total_tracks': 1}, row])
    monkeypatch.setitem(probe.__globals__, 'metadata', lambda url: next(items))
    responses = iter([b'HTTP/2 206\r\nContent-Type: audio/mp4\r\nContent-Range: bytes 0-1023/1234\r\n\r\n1024',
                      b'HTTP/2 503\r\n\r\n0'])
    monkeypatch.setitem(probe.__globals__, 'curl', lambda *args: next(responses))
    with pytest.raises(RuntimeError, match='Probe failed'):
        probe('local', 'local', '1', version, policy)


@pytest.mark.parametrize('template', ['fill-%Y-%m-%d.json', 'egress-%Y-%m.json'])
def test_active_period_cannot_restore_stale_backup(state, template):
    from datetime import datetime, timezone
    cache, backup, run = state
    name = datetime.now(timezone.utc).strftime(template)
    put(backup / name, {'reserved_bytes': 5})
    with pytest.raises(RuntimeError):
        run()
    assert not (cache / name).exists()


@pytest.mark.parametrize('name', ['fill-2026-12-16.json', 'egress-2026-12.json'])
def test_transfer_witness_blocks_loss_and_regression(tmp_path, name):
    from tools.cache_fill import commit_reservation, reserved
    ledger = tmp_path / name
    commit_reservation(ledger, {'reserved_bytes': 42})
    assert reserved(ledger) == 42
    ledger.unlink()
    with pytest.raises(RuntimeError):
        reserved(ledger)
    put(ledger, {'reserved_bytes': 41})
    with pytest.raises(RuntimeError):
        reserved(ledger)


def test_existing_ledger_gets_witness_and_audit_requires_it(state):
    from tools.cache_fill import reserved
    cache, backup, run = state
    run()
    witness = cache / ('.spent-' + LEDGER)
    assert witness.read_bytes() == (cache / LEDGER).read_bytes()
    witness.unlink()
    with pytest.raises(RuntimeError):
        run(True)
    with pytest.raises(RuntimeError):
        run()
    (cache / LEDGER).unlink()
    put(witness, {"reserved_bytes": 8})
    with pytest.raises(RuntimeError):
        reserved(cache / LEDGER)


@pytest.mark.parametrize('field', ['DropInPaths', 'NeedDaemonReload', 'ActiveState'])
def test_loaded_startup_inhibitor(monkeypatch, field):
    import runpy
    import subprocess
    check = runpy.run_path(str(DEPLOY / 'rollout.py'))['check_inhibitor']
    calls = []
    values = {'DropInPaths': str(check.__globals__['HOLD'] / '90-cache-maintenance.conf'),
              'NeedDaemonReload': 'no', 'ActiveState': 'inactive'}
    monkeypatch.setattr(subprocess, 'run', lambda args, **kw: calls.append(args))
    monkeypatch.setattr(subprocess, 'check_output', lambda args, **kw: values[args[3]])
    check()
    assert calls == [['/usr/bin/systemctl', 'daemon-reload']]
    values[field] = 'unexpected'
    with pytest.raises(RuntimeError):
        check()


def test_initialized_period_survives_loss_of_both_files(tmp_path):
    from tools.cache_fill import commit_reservation, reserved
    ledger = tmp_path / 'fill-2026-12-16.json'
    commit_reservation(ledger, {'reserved_bytes': 42})
    ledger.unlink()
    (tmp_path / ('.spent-' + ledger.name)).unlink()
    with pytest.raises(RuntimeError, match='initialized'):
        reserved(ledger)
    assert reserved(tmp_path / 'fill-2026-12-17.json') == 0


def test_excluded_alias_stops_restore_without_discarding_backup(state):
    cache, backup, run = state
    (cache / 'manifest.json').unlink()
    put(backup / 'manifest.json', {'12': {'sha256': 'a' * 64, 'size': 42}})
    with pytest.raises(RuntimeError):
        run()
    assert '12' in json.loads((backup / 'manifest.json').read_text())
    assert not (cache / 'manifest.json').exists()


def test_missing_witness_is_not_a_fresh_period(tmp_path):
    from tools.cache_fill import commit_reservation, reserved
    ledger = tmp_path / 'fill-2026-12-16.json'
    commit_reservation(ledger, {'reserved_bytes': 42})
    (tmp_path / ('.spent-' + ledger.name)).unlink()
    with pytest.raises(RuntimeError):
        reserved(ledger)
