"""Linux-only, separately sandboxed pre-warm task. No DB or storage credentials."""
import array
import fcntl
import json
import os
import re
import stat
import tempfile
from datetime import date

from app.services.audio_cache import capacity_bytes, directory
from tools.cache_activity import activity
from tools.cache_fill import daily_budget, read_plan

# Linux FS_IOC_{GET,SET}FLAGS on 64-bit arm64/x86_64. Use the pinned
# descriptor for chattr -i/+i so a substituted pathname cannot redirect it.
GETFLAGS = 0x80086601
SETFLAGS = 0x40086602
IMMUTABLE = 0x10


def remove(path, expected, manifest, remaining, original):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        current = os.fstat(fd)
        if (not os.path.samestat(current, expected) or current.st_nlink != 1
                or not stat.S_ISREG(current.st_mode) or current.st_uid != os.geteuid()):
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
            if immutable:
                flags[0] &= ~IMMUTABLE
                fcntl.ioctl(fd, SETFLAGS, flags)
            try:
                if not os.path.samestat(path.lstat(), current):
                    raise RuntimeError('Eviction target changed')
                path.unlink()
            except BaseException:
                if immutable:
                    flags[0] |= IMMUTABLE
                    fcntl.ioctl(fd, SETFLAGS, flags)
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
        files[path.stem] = info
    total = sum(info.st_size for info in files.values())
    manifest = root / 'manifest.json'
    try:
        data = json.loads(manifest.read_text())
    except FileNotFoundError:
        # The first seed can stop between the audio rename and publication.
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
    if not root.exists():
        return
    with (root / 'warm.lock').open('a') as warm, (root / 'seed.lock').open('a') as seed:
        fcntl.flock(warm, fcntl.LOCK_EX)
        fcntl.flock(seed, fcntl.LOCK_EX)
        limit = capacity_bytes()
        day, _, budget, used = daily_budget(root)
        plan = read_plan(root, day, min(limit, budget - used))
        played, demand = activity()
        trim(root, limit, played, plan if plan and plan['id'] in demand else None)


if __name__ == '__main__':
    main()
