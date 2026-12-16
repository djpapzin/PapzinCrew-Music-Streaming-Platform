"""Ops-only staged file transaction. Caller freezes writers and drains services.
Run from a fresh root-only transaction directory containing release/{backend,deploy}.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import time

R = Path.cwd()
B = Path('/opt/papzincrew/backend')
P = Path('/opt/papzincrew/cache-recovery/protect-cache.py')
H = Path('/opt/papzincrew/cache-evict')
U = Path('/etc/systemd/system')
E = Path('/etc/papzincrew/cache.env')
C = Path('/var/lib/papzincrew/audio-cache')
W = 'papzincrew-cache-warm.service'
D = U / (W + '.d')
HOLD = U / 'papzincrew-backend.service.d'
SOURCE = R / 'release/deploy/cache'
APP = R / 'release/backend'
OLD = {
    P: '3605dba7d55c4c4afe4090cd9dd515358ef3e68dc94f33e44595699d47dd354a',
    B / 'app/routers/cached_audio.py': '64ceef08eacd82257b5d7fb1294100f18269dcb945c5aa352cc59c0318d5d2f5',
    B / 'app/services/audio_cache.py': '8b453248830374dd3dbd5a0dbc5b382b6d74b196958b2e62c1d991b95403a040',
    B / 'tools/seed_audio_cache.py': '99981fddd09f60d7a7cb6c5ee1821c43af690c1b0a15371148e13509df8fee47',
    B / 'tools/warm_audio_cache.py': '072544ac7225d3209dcc0b52396df0bdc5bfc2375fed0773ad704da51edc20d4',
}
MODULES = ['tools/cache_activity.py', 'tools/cache_fill.py', 'tools/evict_audio_cache.py']
UNITS = [U / ('papzincrew-cache-' + n + '.service') for n in ('plan', 'evict')]
GROUPS = {'hold': [HOLD], 'protect': [P], 'chain': [H, E, *UNITS, D],
          'backend': [B / f for f in MODULES] + list(OLD)[1:]}


def require(ok):
    if not ok:
        raise RuntimeError('Rollout gate failed')


def exists(path):
    return os.path.lexists(path)


def fingerprint(path):
    info = path.lstat()
    meta = [info.st_uid, info.st_gid, info.st_mode]
    if stat.S_ISDIR(info.st_mode):
        return meta + [{p.name: fingerprint(p) for p in path.iterdir()}]
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
    return meta + [hashlib.sha256(path.read_bytes()).hexdigest()]


def stage(path, target):
    if path == H:
        target.mkdir()
        for name in MODULES + ['app/services/audio_cache.py']:
            out = target / name
            out.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(APP / name, out)
        for package in ('app', 'app/services', 'tools'):
            (target / package / '__init__.py').touch()
        for item in [target, *target.rglob('*')]:
            item.chmod(0o755 if item.is_dir() else 0o644)
    elif path == HOLD:
        target.mkdir()
        target.chmod(0o755)
        conf = target / '90-cache-maintenance.conf'
        conf.write_text('[Unit]\nConditionPathExists=!' + str(HOLD / conf.name) + '\n')
        conf.chmod(0o644)
    elif path == D:
        target.mkdir()
        target.chmod(0o755)
        shutil.copyfile(SOURCE / '10-cache.conf', target / '10-cache.conf')
        (target / '10-cache.conf').chmod(0o644)
    else:
        src = APP / path.relative_to(B) if B in path.parents else SOURCE / path.name
        shutil.copyfile(src, target)
        target.chmod(0o700 if path == P else 0o600 if path == E else 0o644)


def prepare():
    require(not exists(C / '.running') and not exists(C / 'warm-plan.json'))
    for sub in ('old', 'stage', 'retired'):
        (R / sub).mkdir()
    journal = {}
    for paths in GROUPS.values():
        for path in paths:
            require(path.parent.resolve(strict=True) == path.parent)
            require(path.parent.stat().st_dev == R.stat().st_dev)
            for parent in path.parents:
                info = parent.stat()
                require(info.st_uid in ((0, 501) if B in path.parents else (0,))
                        and not info.st_mode & 0o022)
            require(not exists(Path(str(path) + '.next')))
            original = None
            if path in OLD:
                original = fingerprint(path)
                require(original[-1] == OLD[path])
                saved = R / 'old' / path.name
                subprocess.run(['cp', '-a', '--', path, saved], check=True)
                require(fingerprint(saved) == original)
            else:
                require(not exists(path))
            target = R / 'stage' / path.name
            stage(path, target)
            journal[path.name] = [original, fingerprint(target), target.stat().st_ino]
    with (R / 'inventory').open('x') as f:
        json.dump(journal, f)
    os.sync()


def check_inhibitor():
    # The unit might already be loaded with the old conditions. Reload and
    # verify the effective drop-in and stopped state before the first rename.
    manager = '/usr/bin/systemctl'
    subprocess.run([manager, 'daemon-reload'], check=True)
    for field, expected in [('DropInPaths', str(HOLD / '90-cache-maintenance.conf')),
                            ('NeedDaemonReload', 'no'), ('ActiveState', 'inactive')]:
        value = subprocess.check_output([manager, 'show', '-p', field, '--value',
                                         'papzincrew-backend.service'], text=True)
        require(value.strip() == expected)


def apply(group, undo=False):
    journal = json.loads((R / 'inventory').read_text())
    paths = GROUPS[group]
    if group == 'backend':
        _, expected, ino = journal[HOLD.name]
        require(fingerprint(HOLD) == expected and HOLD.lstat().st_ino == ino)
        check_inhibitor()
    for path in reversed(paths) if undo else paths:
        old, new, ino = journal[path.name]
        current = fingerprint(path) if exists(path) else None
        if undo:
            if current == old:
                continue
            require(current == new and path.lstat().st_ino == ino)
            if old is None:
                destination = R / 'retired' / path.name
                require(not exists(destination))
                path.rename(destination)
            else:
                saved = R / 'old' / path.name
                require(fingerprint(saved) == old)
                temp = R / ('restore-' + str(time.time_ns()))
                subprocess.run(['cp', '-a', '--', saved, temp], check=True)
                require(fingerprint(temp) == old)
                temp.replace(path)
        else:
            source = R / 'stage' / path.name
            if group == 'hold':
                if current == new and path.lstat().st_ino == ino:
                    continue
                if not exists(source):
                    source = R / 'retired' / path.name
            require(current == old and fingerprint(source) == new and source.stat().st_ino == ino)
            source.replace(path)
        require((fingerprint(path) if exists(path) else None) == (old if undo else new))
    os.sync()


def audit(phase):
    # Use the reviewed copy even following a rollback of the installed script.
    raw = subprocess.check_output(['/usr/bin/python3', '-IB', SOURCE / P.name, '--audit'])
    state = json.loads(raw)
    history = sorted(R.glob('snapshot-*.json'))
    require((phase == 'before') == (not history))
    size = sum(state['files'].values())
    for previous in history:
        old = json.loads(previous.read_text())
        for name, value in old['reservations'].items():
            require(state['reservations'].get(name, -1) >= value)
        for key, row in old['manifest'].items():
            if row['sha256'] in state['files']:
                require(state['manifest'].get(key) == row)
    if phase == 'after':
        require(size <= 5_000_000_000)
    name = R / ('snapshot-%d.json' % time.time_ns())
    with name.open('xb') as f:
        f.write(raw)
        f.flush()
        os.fsync(f.fileno())
    print(phase, len(state['files']), size, len(state['manifest']), len(state['reservations']))


if __name__ == '__main__':
    os.umask(0o077)
    require(os.geteuid() == R.stat().st_uid == 0 and stat.S_IMODE(R.stat().st_mode) == 0o700)
    action, *args = sys.argv[1:]
    if action == 'prepare':
        prepare()
    elif action in ('apply', 'undo'):
        apply(*args, undo=action == 'undo')
    elif action == 'audit' and args in (['before'], ['gate'], ['after'], ['rollback']):
        audit(*args)
    else:
        raise SystemExit('Invalid action')
