"""Shared daily accounting and bounded handoff to the offline eviction job."""
import errno
import json
import os
import re
import tempfile
from datetime import datetime, timezone


def daily_budget(root):
    day = datetime.now(timezone.utc).date().isoformat()
    budget = min(int(os.getenv('AUDIO_CACHE_FILL_BYTES', '500000000')), 500_000_000)
    ledger = root / f'fill-{day}.json'
    used = reserved(ledger)
    return day, ledger, budget, used


def write_plan(root, plan):
    # Called under warm.lock. No source URLs, paths or credentials cross over.
    with tempfile.NamedTemporaryFile(dir=root, mode='w', delete=False) as output:
        json.dump(plan, output)
        output.flush()
        os.fsync(output.fileno())
    os.replace(output.name, root / 'warm-plan.json')


def read_plan(root, day, available):
    try:
        plan = read_json(root / 'warm-plan.json')
    except FileNotFoundError:
        return None
    if (isinstance(plan, dict) and plan.get('day') == day
            and isinstance(plan.get('version'), str) and re.fullmatch('[0-9a-f]{24}', plan['version'])
            and type(plan.get('id')) is int and type(plan.get('size')) is int
            and 0 < plan['size'] <= available):
        return plan
    return None


def check_file(info):
    import stat
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
            or info.st_uid != os.geteuid() or info.st_gid != os.getegid()
            or stat.S_IMODE(info.st_mode) != 0o600):
        raise RuntimeError('Unexpected cache file')


def read_json(path):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, 'r') as stream:
        info = os.fstat(fd)
        check_file(info)
        if not os.path.samestat(info, path.lstat()):
            raise RuntimeError('Cache metadata changed')
        return json.load(stream)


def period_key(ledger):
    return 'user.papzincrew.' + ledger.name.split('-')[0]


def initialized(ledger):
    try:
        latest = os.getxattr(ledger.parent, period_key(ledger), follow_symlinks=False).decode('ascii')
    except OSError as exc:
        if exc.errno != errno.ENODATA:
            raise
        return False
    if latest > ledger.name:
        raise RuntimeError('Cache accounting period regressed')
    return latest == ledger.name


def reserved(ledger):
    # Caller holds the per-resource lock. Never reset to zero on partial loss.
    witness = ledger.with_name('.spent-' + ledger.name)
    if initialized(ledger) and not os.path.lexists(ledger):
        raise RuntimeError('Missing initialized cache reservation')
    amounts = []
    for path in (ledger, witness):
        if not os.path.lexists(path):
            amounts.append(0)
            continue
        value = read_json(path)['reserved_bytes']
        if type(value) is not int or value < 0:
            raise ValueError('Invalid cache reservation')
        amounts.append(value)
    if amounts[0] < amounts[1] or (os.path.lexists(witness) and not os.path.lexists(ledger)):
        raise RuntimeError('Missing or regressed cache reservation')
    return amounts[0]


def commit_reservation(ledger, data):
    # Persist an independent high-water mark before publishing the ledger.
    # An interruption between renames blocks transfers pending reconciliation.
    directory = os.open(ledger.parent, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        # Directory xattrs survive loss of both individual reservation files.
        if not initialized(ledger):
            os.setxattr(directory, period_key(ledger), ledger.name.encode('ascii'))
            os.fsync(directory)
        for path in (ledger.with_name('.spent-' + ledger.name), ledger):
            with tempfile.NamedTemporaryFile(dir=ledger.parent, mode='w', delete=False) as out:
                json.dump(data, out)
                out.flush()
                os.fsync(out.fileno())
            os.replace(out.name, path)
            os.fsync(directory)
    finally:
        os.close(directory)
