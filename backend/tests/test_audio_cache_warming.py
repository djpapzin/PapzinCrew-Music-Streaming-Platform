import io
import json
from types import SimpleNamespace
from unittest.mock import MagicMock
from botocore.exceptions import ClientError
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from tools import warm_audio_cache as warm


@pytest.fixture
def job(tmp_path,monkeypatch):
    monkeypatch.setenv('AUDIO_CACHE_DIR',str(tmp_path))
    monkeypatch.setenv('AUDIO_CACHE_WARM_ENABLED','1')
    monkeypatch.setenv('AUDIO_CACHE_FILL_BYTES','10')
    monkeypatch.setenv('ANONYMOUS_STATS_DIR',str(tmp_path/'stats'))
    engine = create_engine('sqlite://')
    warm.Mix.__table__.create(engine)
    db = Session(engine)
    source = 'https://s3.us-east-005.backblazeb2.com/bucket/'
    for i in (1, 2):
        db.add(warm.Mix(id=i, file_path=source+str(i), availability='public',
                        artist_id=1, title=str(i), duration_seconds=1, file_size_mb=1,
                        quality_kbps=128, play_count=3-i))
    db.commit()
    monkeypatch.setattr(warm, 'SessionLocal', lambda: Session(engine))
    s3=MagicMock();s3.head_object.return_value={'ContentLength':6,'ETag':'"abcdef"'}
    s3.get_object.side_effect=lambda **kwargs:{'Body':io.BytesIO(b'123456')}
    storage=SimpleNamespace(s3=s3,bucket='bucket',endpoint_url='https://s3.us-east-005.backblazeb2.com')
    monkeypatch.setattr(warm,'B2Storage',lambda:storage)
    monkeypatch.setattr(warm.shutil,'disk_usage',lambda root:SimpleNamespace(free=30_000_000_000))
    seed=MagicMock();monkeypatch.setattr(warm,'seed',seed)
    return tmp_path,s3,seed,db


def test_warming_stays_within_daily_reservation_and_does_not_refetch(job):
    root,s3,seed,db=job
    warm.main();warm.main()
    assert s3.get_object.call_count==1 and seed.call_count==1
    assert json.loads(next(root.glob('fill-*.json')).read_text())['reserved_bytes']==6
    assert not (root/'warming.part').exists()


def test_failed_transfer_stops_and_keeps_reservation(job):
    root,s3,seed,db=job
    s3.get_object.side_effect=RuntimeError('download cap reached')
    with pytest.raises(RuntimeError): warm.main()
    assert s3.get_object.call_count==1 and not seed.called
    assert json.loads(next(root.glob('fill-*.json')).read_text())['reserved_bytes']==6


def test_disabled_job_has_no_network_calls(job,monkeypatch):
    root,s3,seed,db=job
    monkeypatch.setenv('AUDIO_CACHE_WARM_ENABLED','0')
    warm.main()
    assert not s3.head_object.called and not s3.get_object.called


def test_failed_mix_is_prioritized_without_expanding_daily_budget(job,monkeypatch):
    root,s3,seed,db=job
    stats=root/'stats';stats.mkdir();(stats/'2026-10-30.json').write_text(json.dumps({'mixes':{'2':{'failures':1}}}))
    monkeypatch.setenv('ANONYMOUS_STATS_DIR',str(stats))
    assert warm.activity()[1] == {2: 1}
    warm.main()
    assert s3.get_object.call_args.kwargs['Key']=='2'
    assert s3.get_object.call_count==1
    assert json.loads(next(root.glob('fill-*.json')).read_text())['reserved_bytes']==6


def test_nonpublic_never_downloaded_even_if_selected(job):
    root,s3,seed,db=job
    db.query(warm.Mix).update({'availability': 'unlisted'})
    db.commit()
    warm.main()
    assert not s3.head_object.called and not s3.get_object.called


def test_missing_source_is_skipped_without_consuming_download_budget(job):
    root,s3,seed,db=job
    s3.head_object.side_effect=[ClientError({'Error':{'Code':'404'},'ResponseMetadata':{'HTTPStatusCode':404}},'HeadObject'),{'ContentLength':6,'ETag':'"abcdef"'}]
    warm.main()
    assert s3.head_object.call_count==2 and s3.get_object.call_count==1
    assert s3.get_object.call_args.kwargs['Key']=='2'
    assert json.loads(next(root.glob('fill-*.json')).read_text())['reserved_bytes']==6


@pytest.mark.parametrize('code,status',[('AccessDenied',403),('TooManyRequests',429),('InternalError',500)])
def test_service_and_quota_failures_still_stop_before_downloading(job,code,status):
    root,s3,seed,db=job
    s3.head_object.side_effect=ClientError({'Error':{'Code':code},'ResponseMetadata':{'HTTPStatusCode':status}},'HeadObject')
    with pytest.raises(ClientError): warm.main()
    assert s3.head_object.call_count==1 and not s3.get_object.called
    assert not list(root.glob('fill-*.json'))


@pytest.mark.parametrize('url,expected', [
    ('https://s3.us-east-005.backblazeb2.com/bucket/a%20b.mp3','a b.mp3'),
    ('https://f005.backblazeb2.com/file/bucket/a%20b.mp3','a b.mp3'),
    ('https://f006.backblazeb2.com/file/bucket/a.mp3',None),
    ('https://f005.backblazeb2.com/file/other/a.mp3',None),
    ('https://evil.example/file/bucket/a.mp3',None),
    ('https://f005.backblazeb2.com/file/bucket/a.mp3?x=1',None),
])
def test_source_bucket_boundary(url,expected):
    storage=SimpleNamespace(bucket='bucket',endpoint_url='https://s3.us-east-005.backblazeb2.com')
    assert warm.source_key(url,storage)==expected


@pytest.mark.parametrize('field', ['attempts', 'starts', 'listen_ms', 'resumes'])
def test_demand_precedes_popularity_and_cold_rows_are_excluded(job, field):
    root, s3, seed, db = job
    db.get(warm.Mix, 2).play_count = 0
    db.commit()
    assert [m[0] for m in warm.candidates(db, {})] == [1]
    stats = root / 'stats/listener'
    stats.mkdir(parents=True)
    (stats / '2026-12-16.json').write_text(json.dumps({'mixes': {'2': {field: 1}}}))
    warm.main()
    assert s3.get_object.call_args.kwargs['Key'] == '2'


def test_capacity_prevents_transfer_and_reservation(job, monkeypatch):
    root, s3, seed, db = job
    monkeypatch.setenv('AUDIO_CACHE_MAX_BYTES', '5')
    warm.main()
    assert not s3.get_object.called and not list(root.glob('fill-*.json'))
    (root / ('a'*64 + '.audio')).write_bytes(b'123456')
    s3.reset_mock()
    with pytest.raises(RuntimeError, match='over capacity'):
        warm.main()
    assert not s3.head_object.called
