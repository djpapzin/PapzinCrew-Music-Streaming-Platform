"""Read retained anonymous daily aggregates, never the test bucket."""
import json
import os
from datetime import date
from pathlib import Path


def activity():
    root = Path(os.getenv('ANONYMOUS_STATS_DIR', '/var/lib/papzincrew/anonymous-stats'))
    played = {}
    demand = {}
    for bucket in (root, root / 'listener'):
        days = sorted(bucket.glob('????-??-??.json'))[-30:]
        for path in days:
            try:
                day = date.fromisoformat(path.stem)
                mixes = json.loads(path.read_text()).get('mixes', {})
            except (OSError, ValueError, AttributeError):
                continue
            if not isinstance(mixes, dict):
                continue
            for key, row in mixes.items():
                try:
                    ident = int(key)
                    starts, resumes, listened, attempts, failures = (
                        max(0, int(row.get(field, 0))) for field in
                        ('starts', 'resumes', 'listen_ms', 'attempts', 'failures'))
                except (ValueError, TypeError, AttributeError, OverflowError):
                    continue
                if starts or resumes or listened:
                    played[ident] = max(day, played.get(ident, date.min))
                hits = attempts + failures + starts + resumes + bool(listened)
                if hits and path in days[-2:]:
                    demand[ident] = demand.get(ident, 0) + hits
    return played, demand
