"""Root oneshot for Linux arm64/x86_64. Run with python3 -I -B.
Only cooperating writers, no nested mounts. No environment path overrides.
"""
import array
import ctypes
import errno
import fcntl
import json
import os
import pwd
import re
import secrets
import stat
import sys
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

CACHE = Path('/var/lib/private/papzincrew/audio-cache')
PUBLIC = Path('/var/lib/papzincrew/audio-cache')
RECOVERY = Path('/opt/papzincrew/cache-recovery')
SAFE = os.O_NONBLOCK | os.O_NOFOLLOW | os.O_CLOEXEC
ROOT = (0, 0)
LIMITS = {'fill': 500_000_000, 'egress': 500_000_000_000}


def require(ok):
    if not ok:
        raise RuntimeError('Unsafe cache or recovery state')


def validate(st, owner, mode=0o600, links=1):
    require(stat.S_ISREG(st.st_mode) and st.st_nlink == links and
            (st.st_uid, st.st_gid) == owner and stat.S_IMODE(st.st_mode) == mode)


def lookup(directory, name):
    try:
        return os.stat(name, dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        return None


def verify(directory, name, fd, owner):
    st = os.fstat(fd)
    validate(st, owner)
    named = lookup(directory, name)
    require(named and os.path.samestat(st, named))
    return st


@contextmanager
def opened(directory, name, owner, create=False):
    before = lookup(directory, name)
    if before:
        validate(before, owner)
    flags = os.O_RDONLY
    if create:
        flags = os.O_RDWR | os.O_CREAT
        if not before:
            flags |= os.O_EXCL
    fd = os.open(name, flags | SAFE, 0o600, dir_fd=directory)
    try:
        st = verify(directory, name, fd, owner)
        require(not before or os.path.samestat(st, before))
        yield fd
        verify(directory, name, fd, owner)
    finally:
        os.close(fd)


@contextmanager
def lock(cache, name, owner, mode, create=True):
    # Drop both IDs before any create. Keep the flock on this descriptor.
    uid, gid = os.geteuid(), os.getegid()
    if uid == 0:
        os.setgroups([])
    try:
        os.setegid(owner[1])
        os.seteuid(owner[0])
        with opened(cache, name, owner, create) as fd:
            os.seteuid(uid)
            os.setegid(gid)
            fcntl.flock(fd, mode)
            require(verify(cache, name, fd, owner).st_size == 0)
            yield
    finally:
        os.seteuid(uid)
        os.setegid(gid)


def read(directory, name, owner):
    with opened(directory, name, owner) as fd:
        with os.fdopen(fd, 'r', closefd=False) as stream:
            data = json.load(stream)
            require(isinstance(data, dict))
            return data


def publish(directory, name, owner, data, *, restore):
    # Restore by fd only. No named source in a user-writable directory.
    # linkat fails EEXIST even for a dangling symlink. No replace fallback.
    tmp = '.backup-' + secrets.token_hex(16)
    if restore:
        fd = os.open('.', os.O_TMPFILE | os.O_RDWR | SAFE, 0o600, dir_fd=directory)
    else:
        fd = os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_RDWR | SAFE, 0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, 'w', closefd=False) as stream:
            json.dump(data, stream)
            stream.flush()
        os.fchown(fd, *owner)
        os.fchmod(fd, 0o600)
        os.fsync(fd)
        validate(os.fstat(fd), owner, links=0 if restore else 1)
        if restore:
            linkat = ctypes.CDLL(None, use_errno=True).linkat
            if linkat(fd, b'', directory, os.fsencode(name), 0x1000):  # AT_EMPTY_PATH
                raise OSError(ctypes.get_errno(), 'Exclusive restore failed')
        else:
            verify(directory, tmp, fd, owner)
            existing = lookup(directory, name)
            if existing:
                validate(existing, owner)
            os.replace(tmp, name, src_dir_fd=directory, dst_dir_fd=directory)
        verify(directory, name, fd, owner)
        os.fsync(directory)
    finally:
        os.close(fd)


def audio(cache, owner, audit):
    sizes = {}
    for name in os.listdir(cache):
        if not name.endswith('.audio'):
            continue
        require(re.fullmatch('[0-9a-f]{64}[.]audio', name))
        with opened(cache, name, owner) as fd:
            flags = array.array('I', [0])
            fcntl.ioctl(fd, 0x80086601, flags)
            if not audit and not flags[0] & 16:
                verify(cache, name, fd, owner)
                flags[0] |= 16
                fcntl.ioctl(fd, 0x40086602, flags)
                flags[0] = 0
                fcntl.ioctl(fd, 0x80086601, flags)
            require(flags[0] & 16)
            sizes[name[:-6]] = os.fstat(fd).st_size
    return sizes


def reservation(kind, data):
    used = data['reserved_bytes']
    require(type(used) is int and 0 <= used <= LIMITS[kind])
    return used


def run(cache, backup, owner, audit=False, bootstrap=False):
    if bootstrap:
        require(not audit and not lookup(backup, 'bootstrap-v1.json'))
    snapshot = {'reservations': {}}
    for kind, resource in [('manifest', 'seed'), ('fill', 'warm'), ('egress', 'egress')]:
        # Never wait for warm while holding seed. Manifest restoration needs
        # exclusive seed. Ledgers take their own lock first, then shared seed.
        missing = kind == 'manifest' and not lookup(cache, 'manifest.json')
        shared = audit or (kind == 'manifest' and not missing)
        with lock(cache, resource + '.lock', owner,
                  fcntl.LOCK_SH if shared else fcntl.LOCK_EX, not audit):
            if kind == 'manifest':
                sizes = audio(cache, owner, audit)
                live = lookup(cache, 'manifest.json')
                if not live:
                    require(not shared)
                    saved = read(backup, 'manifest.json', ROOT)
                    # The legacy exclusion must not silently drop a live alias.
                    require('12' not in saved)
                    restored = {k: v for k, v in saved.items()
                                if sizes.get(v['sha256']) == v['size']}
                    publish(cache, 'manifest.json', owner, restored, restore=True)
                rows = read(cache, 'manifest.json', owner)
                for row in rows.values():
                    require(type(row['size']) is int and row['size'] > 0 and
                            sizes.get(row['sha256']) == row['size'])
                snapshot.update(files=sizes, manifest=rows)
                if audit:
                    require(rows == read(backup, 'manifest.json', ROOT))
                else:
                    publish(backup, 'manifest.json', ROOT, rows, restore=False)
                continue
            with lock(cache, 'seed.lock', owner, fcntl.LOCK_SH, False):
                now = datetime.now(timezone.utc)
                active = f'fill-{now:%Y-%m-%d}.json' if kind == 'fill' else f'egress-{now:%Y-%m}.json'
                key = 'user.papzincrew.' + kind
                try:
                    latest = os.getxattr(cache, key).decode('ascii')
                    require(latest <= active)
                except OSError as exc:
                    if exc.errno != errno.ENODATA:
                        raise
                    latest = None
                names = {n.removeprefix('.spent-') for n in os.listdir(cache)}
                if latest:
                    names.add(latest)
                for name in names | set(os.listdir(backup)):
                    if not name.startswith(kind + '-') or not name.endswith('.json'):
                        continue
                    pattern = r'fill-\d{4}-\d\d-\d\d.json' if kind == 'fill' else r'egress-\d{4}-\d\d.json'
                    require(re.fullmatch(pattern.replace('.', '[.]'), name))
                    saved = read(backup, name, ROOT) if lookup(backup, name) else None
                    previous = reservation(kind, saved) if saved is not None else 0
                    witness = '.spent-' + name
                    mark = read(cache, witness, owner) if lookup(cache, witness) else None
                    if mark is not None:
                        previous = max(previous, reservation(kind, mark))
                    if not lookup(cache, name):
                        # An asynchronous backup cannot prove the latest spend.
                        require(not audit and name != active and saved is not None)
                        require(reservation(kind, saved) >= previous)
                        publish(cache, name, owner, saved, restore=True)
                    data = read(cache, name, owner)
                    used = reservation(kind, data)
                    require(used >= previous)
                    if name == active and latest != active:
                        require(bootstrap)
                        os.setxattr(cache, key, active.encode('ascii'))
                        os.fsync(cache)
                    if mark != data:
                        require(not audit)
                        if mark is None:
                            require(bootstrap)
                            publish(cache, witness, owner, data, restore=True)
                        else:
                            # Legacy writers can advance a ledger during migration.
                            # Replace only the witness, as the unprivileged owner.
                            uid, gid = os.geteuid(), os.getegid()
                            try:
                                os.setegid(owner[1])
                                os.seteuid(owner[0])
                                publish(cache, witness, owner, data, restore=False)
                            finally:
                                os.seteuid(uid)
                                os.setegid(gid)
                    snapshot['reservations'][name] = used
                    if audit:
                        require(saved == data)
                    elif data != saved:
                        publish(backup, name, ROOT, data, restore=False)
    if bootstrap:
        publish(backup, 'bootstrap-v1.json', ROOT, {'complete': True}, restore=True)
    if not audit:
        publish(backup, 'protection-status.json', ROOT,
                dict(protected_audio_files=len(sizes), metadata_backup=True,
                     generation=secrets.token_hex(16)), restore=False)
    return snapshot


def main():
    require(sys.argv[1:] in ([], ['--audit'], ['--bootstrap']))
    user = pwd.getpwnam('papzincrew-backend')
    owner = user.pw_uid, user.pw_gid
    require(all(owner) and PUBLIC.resolve(strict=True) == CACHE)
    cache = os.open(CACHE, os.O_DIRECTORY | SAFE)
    backup = os.open(RECOVERY, os.O_DIRECTORY | SAFE)
    for directory, identity in [(cache, owner), (backup, ROOT)]:
        st = os.fstat(directory)
        require((st.st_uid, st.st_gid, stat.S_IMODE(st.st_mode)) == (*identity, 0o700))
    require(os.path.samestat(PUBLIC.stat(), os.fstat(cache)))
    audit = sys.argv[1:] == ['--audit']
    snapshot = run(cache, backup, owner, audit, sys.argv[1:] == ['--bootstrap'])
    if audit:
        print(json.dumps(snapshot))


if __name__ == '__main__':
    main()
