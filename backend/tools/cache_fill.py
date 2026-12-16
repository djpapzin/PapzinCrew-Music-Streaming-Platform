"""Shared daily accounting and bounded handoff to the offline eviction job."""
import json
import os
import re
import tempfile
from datetime import datetime, timezone


def daily_budget(root):
    day = datetime.now(timezone.utc).date().isoformat()
    budget = min(int(os.getenv('AUDIO_CACHE_FILL_BYTES', '500000000')), 500_000_000)
    ledger = root / f'fill-{day}.json'
    try:
        used = json.loads(ledger.read_text())['reserved_bytes']
    except FileNotFoundError:
        used = 0
    if type(used) is not int or used < 0:
        raise ValueError('Invalid cache fill reservation')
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
        plan = json.loads((root / 'warm-plan.json').read_text())
    except FileNotFoundError:
        return None
    if (isinstance(plan, dict) and plan.get('day') == day
            and isinstance(plan.get('version'), str) and re.fullmatch('[0-9a-f]{24}', plan['version'])
            and type(plan.get('id')) is int and type(plan.get('size')) is int
            and 0 < plan['size'] <= available):
        return plan
    return None
