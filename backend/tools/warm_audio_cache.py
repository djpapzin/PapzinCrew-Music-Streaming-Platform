"""Conservative once-daily cache fill; B2's account-level $0 caps stay authoritative.

Downloads at most 500 MB/day, never on a listener's cache miss. Reservations are
not refunded on errors. Any transfer failure stops the run; no immediate retry.
"""
import fcntl
import json
import os
import shutil
import sys
import time
from botocore.exceptions import ClientError
from tools.cache_fill import commit_reservation, daily_budget, read_plan, write_plan
from sqlalchemy import case
from tools.cache_activity import activity
from app.db.database import SessionLocal
from app.models.models import Mix
from app.services.audio_cache import capacity_bytes, directory, entry, version
from app.services.b2_storage import B2Storage
from tools.seed_audio_cache import main as seed, source_key


def candidates(db, demand):
    # Bound both SQL parameters and remote metadata probes. Popularity breaks ties.
    ids = sorted(demand, key=demand.get, reverse=True)[:100]
    rank = case({i: demand[i] for i in ids}, value=Mix.id, else_=0) if ids else None
    order = [Mix.play_count.desc().nullslast(), Mix.id]
    if rank is not None:
        order.insert(0, rank.desc())
    query = db.query(Mix).filter(
        (Mix.availability == 'public') | Mix.availability.is_(None),
        (Mix.play_count > 0) | Mix.id.in_(ids))
    return [(m.id, m.file_path, m.availability)
            for m in query.order_by(*order).limit(100).all()]


def acquire_warm(fd, timeout=30):
    # PathChanged may launch the protector just as eviction finishes.
    deadline = time.monotonic() + timeout
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return
        except BlockingIOError as exc:
            if time.monotonic() >= deadline:
                raise RuntimeError('Cache warm lock busy') from exc
            time.sleep(0.1)


def main(*, plan_only=False):
    if os.getenv('AUDIO_CACHE_WARM_ENABLED') != '1':
        print('Cache warming disabled'); return
    root=directory();root.mkdir(parents=True,exist_ok=True,mode=0o700)
    with (root/'warm.lock').open('a') as lock:
        if plan_only:
            fcntl.flock(lock, fcntl.LOCK_EX)
            write_plan(root, {})
        else:
            acquire_warm(lock)
        day, ledger, budget, used = daily_budget(root)
        limit = capacity_bytes()
        occupied = sum(p.stat().st_size for p in root.glob('*.audio'))
        if not plan_only and occupied > limit:
            raise RuntimeError('Cache over capacity: run the isolated eviction service first')
        if used >= budget or (not plan_only and occupied == limit):
            return
        _, demand = activity()
        if plan_only and not demand:
            return
        storage=B2Storage()
        if not storage.s3: raise RuntimeError('Existing B2 configuration unavailable')
        with SessionLocal() as db:
            mixes = candidates(db, demand)
        # A newly evicted popular mix must not take the planned slot.
        plan = read_plan(root, day, min(limit, budget - used))
        if plan:
            mixes.sort(key=lambda row: row[0] != plan['id'])
        for ident,source,visibility in mixes:
            if plan_only and ident not in demand:
                continue
            if used>=budget: break
            if (visibility or 'public')!='public': continue
            if entry(ident,source,visibility): continue
            key=source_key(source,storage)
            if key is None: continue
            try:
                head=storage.s3.head_object(Bucket=storage.bucket,Key=key)
            except ClientError as error:
                if error.response.get('ResponseMetadata',{}).get('HTTPStatusCode') == 404 or error.response.get('Error',{}).get('Code') in ('404','NoSuchKey','NotFound'):
                    print(json.dumps({'mix':ident,'warming_skipped':True,'reason':'source_missing'}),flush=True)
                    continue
                # Authentication, quota and other service failures still stop
                # the run; do not retry transfers or relax the free allowance.
                raise
            size=head['ContentLength']
            # Single-part MD5 ETags are required for a byte-exact seed.
            if '-' in head['ETag'] or not size or size>budget-used: continue
            if size > limit:
                continue
            if plan_only:
                if shutil.disk_usage(root).free - 2 * size >= 15_000_000_000:
                    write_plan(root, {'day': day, 'id': ident, 'version': version(source), 'size': size})
                return
            occupied=sum(p.stat().st_size for p in root.glob('*.audio'))
            if occupied + size > limit: continue
            if shutil.disk_usage(root).free-2*size<15000000000: break
            used+=size
            commit_reservation(ledger, {'day': day, 'reserved_bytes': used, 'limit_bytes': budget})
            scratch=root/'warming.part'
            try:
                response=storage.s3.get_object(Bucket=storage.bucket,Key=key,IfMatch=head['ETag'])
                try:
                    with scratch.open('wb') as output:
                        os.chmod(scratch,0o600);remaining=size
                        while remaining:
                            chunk=response['Body'].read(min(1048576,remaining))
                            if not chunk: raise RuntimeError('Incomplete audio transfer')
                            output.write(chunk);remaining-=len(chunk)
                finally: response['Body'].close()
                sys.argv=['seed_audio_cache.py','--mix-id',str(ident),'--file',str(scratch)]
                seed()
            except BaseException:
                print(json.dumps({'mix':ident,'warming_stopped':True,'reservation_kept':True}))
                raise
            finally:
                scratch.unlink(missing_ok=True)
        print(json.dumps({'day':day,'reserved_download_bytes':used,'daily_limit_bytes':budget}))


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--plan', action='store_true', help='Inspect demand without downloading audio')
    main(plan_only=parser.parse_args().plan)
