"""Linux-only, separately sandboxed pre-warm task. No DB or storage credentials."""
import array
import fcntl
import json
import os
import re
import stat
import tempfile
from contextlib import contextmanager
from datetime import date

from app.services.audio_cache import capacity_bytes, directory
from tools.cache_activity import activity
from tools.cache_fill import check_file, daily_budget, read_json, read_plan

# Linux FS_IOC_{GET,SET}FLAGS on 64-bit arm64/x86_64. Use the pinned
# descriptor for chattr -i/+i so a substituted pathname cannot redirect it.
GETFLAGS = 0x80086601
SETFLAGS = 0x40086602
IMMUTABLE = 0x10


@contextmanager
def locked(path):
    fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        info = os.fstat(fd)
        check_file(info)
        if info.st_size or not os.path.samestat(info, path.lstat()):
            raise RuntimeError('Cache lock changed')
        yield
    finally:
        os.close(fd)


def set_flags(fd, value):
    flags = array.array('I', [value])
    fcntl.ioctl(fd, SETFLAGS, flags)
    flags[0] = value ^ IMMUTABLE
    fcntl.ioctl(fd, GETFLAGS, flags)
    if (flags[0] ^ value) & IMMUTABLE:
        raise RuntimeError('Immutable flag change failed')


def remove(path, expected, manifest, remaining, original):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        current = os.fstat(fd)
        check_file(current)
        if not os.path.samestat(current, expected):
            raise RuntimeError('Unsafe eviction target')
        # Skip active range responses. Never evict a newer file in their place.
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        flags = array.array('I', [0])
        fcntl.ioctl(fd, GETFLAGS, flags)
        immutable = bool(flags[0] & IMMUTABLE)
        # Only unpublish after obtaining the exclusive lock. An interrupted
        # run may leave an orphan, but never advertises a missing object.
        publish(manifest, remaining)
        try:
            try:
                if not os.path.samestat(path.lstat(), current):
                    raise RuntimeError('Eviction target changed')
                if immutable:
                    set_flags(fd, flags[0] & ~IMMUTABLE)
                check_file(os.fstat(fd))
                if not os.path.samestat(path.lstat(), current):
                    raise RuntimeError('Eviction target changed')
                path.unlink()
            except BaseException:
                if immutable:
                    set_flags(fd, flags[0])
                raise
        except BaseException:
            publish(manifest, original)
            raise
    finally:
        os.close(fd)


def publish(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, mode='w', delete=False) as output:
        json.dump(data, output)
        output.flush()
        os.fsync(output.fileno())
    os.replace(output.name, path)


def trim(root, limit, played, plan=None):
    files = {}
    for path in root.glob('*.audio'):
        info = path.lstat()
        if (not re.fullmatch('[0-9a-f]{64}', path.stem) or not stat.S_ISREG(info.st_mode)
                or info.st_nlink != 1 or info.st_uid != os.geteuid()):
            raise RuntimeError('Unexpected audio cache file')
        check_file(info)
        files[path.stem] = info
    total = sum(info.st_size for info in files.values())
    manifest = root / 'manifest.json'
    try:
        data = read_json(manifest)
    except FileNotFoundError:
        # A lost manifest is indistinguishable from an interrupted first
        # seed. Only the locked protector may recover aliases.
        if files:
            raise RuntimeError('Recover missing manifest before eviction')
        data = {}
    last = {}
    for key, item in data.items():
        digest = item['sha256']
        last[digest] = max(last.get(digest, date.min), played.get(int(key), date.min))
    # Recover stale aliases after interruption. Never infer a path from JSON.
    valid = {k: v for k, v in data.items() if v['sha256'] in files}
    if valid != data:
        publish(manifest, valid)
        data = valid

    target = limit
    if plan:
        item = data.get(str(plan['id']))
        if (not item or item.get('version') != plan['version'] or item.get('size') != plan['size']
                or files[item['sha256']].st_size != plan['size']):
            target -= plan['size']

    def recency(digest):
        info = files[digest]
        # Retained listener days take precedence over incidental filesystem reads.
        return last.get(digest, date.min), info.st_atime_ns, digest

    for digest in sorted(files, key=recency):
        if total <= target:
            break
        remaining = {k: v for k, v in data.items() if v['sha256'] != digest}
        remove(root / (digest + '.audio'), files[digest], manifest, remaining, data)
        data = remaining
        total -= files[digest].st_size
    print(json.dumps({'audio_bytes': total, 'limit_bytes': limit}))


def main():
    if os.getenv('AUDIO_CACHE_WARM_ENABLED') != '1':
        return
    root = directory()
    info = root.lstat()
    if (not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o700
            or info.st_uid != os.geteuid() or info.st_gid != os.getegid()):
        raise RuntimeError('Unsafe cache directory')
    with locked(root / 'warm.lock'), locked(root / 'seed.lock'):
        limit = capacity_bytes()
        day, _, budget, used = daily_budget(root)
        plan = read_plan(root, day, min(limit, budget - used))
        played, demand = activity()
        trim(root, limit, played, plan if plan and plan['id'] in demand else None)


if __name__ == '__main__':
    main()
