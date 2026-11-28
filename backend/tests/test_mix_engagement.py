from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.models.models import Artist, Base, Mix
from app.rate_limit import InMemoryRateLimiter
from app.routers import mix_engagement


@pytest.fixture
def client(tmp_path, monkeypatch):
    engine = create_engine('sqlite://', connect_args={'check_same_thread': False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine, expire_on_commit=False)()
    artist = Artist(name='DJ Papzin')
    session.add(artist); session.flush()
    session.add_all([
        Mix(id=10, title='Cruize Friday 10', duration_seconds=1200, file_path='https://audio/public.mp3',
            file_size_mb=20, quality_kbps=192, availability='public', artist_id=artist.id),
        Mix(id=11, title='Private preview', duration_seconds=1200, file_path='https://audio/private.mp3',
            file_size_mb=20, quality_kbps=192, availability='unlisted', artist_id=artist.id),
        Mix(id=12, title='TEST ONLY browser fixture', duration_seconds=30, file_path='https://audio/test.mp3',
            file_size_mb=1, quality_kbps=128, availability='public', artist_id=artist.id),
    ])
    session.commit()
    monkeypatch.setenv('MIX_ENGAGEMENT_DIR', str(tmp_path / 'engagement'))
    monkeypatch.setenv('ADMIN_API_KEY', 'owner-test')
    monkeypatch.setattr(mix_engagement, 'get_db', lambda: iter([session]))
    monkeypatch.setattr(mix_engagement, 'rate_limiter', InMemoryRateLimiter())
    app = FastAPI(); app.include_router(mix_engagement.router)
    with TestClient(app) as test_client:
        yield test_client
    session.close()


def submission(visitor, **changes):
    data = {'visitor_id': str(visitor), 'rating': 5, 'comment': 'Loved the transitions.', 'name': 'Crew listener'}
    data.update(changes)
    return data


def test_rating_updates_and_comments_require_owner_approval(client):
    visitor = uuid4()
    response = client.post('/mix-engagement/10', json=submission(visitor))
    assert response.status_code == 201
    assert response.json()['rating_count'] == 1
    assert response.json()['average_rating'] == 5
    assert response.json()['comments'] == []

    public = client.get(f'/mix-engagement/10?visitor_id={visitor}').json()
    assert public['viewer_rating'] == 5 and public['comments'] == []
    assert client.get('/admin/mix-engagement').status_code == 403
    admin = client.get('/admin/mix-engagement', headers={'X-Admin-Api-Key': 'owner-test'}).json()['comments']
    assert len(admin) == 1 and admin[0]['status'] == 'pending'

    path = f"/admin/mix-engagement/10/{admin[0]['id']}"
    published = client.patch(path, json={'status': 'published'}, headers={'X-Admin-Api-Key': 'owner-test'})
    assert published.status_code == 200
    assert client.get('/mix-engagement/10').json()['comments'][0]['comment'] == 'Loved the transitions.'

    updated = client.post('/mix-engagement/10', json=submission(visitor, rating=3, comment=''))
    assert updated.status_code == 201
    assert updated.json()['rating_count'] == 1 and updated.json()['average_rating'] == 3
    assert client.post('/mix-engagement/10', json=submission(visitor, rating=None)).status_code == 409

    hidden = client.patch(path, json={'status': 'hidden'}, headers={'X-Admin-Api-Key': 'owner-test'})
    assert hidden.status_code == 200
    assert client.get('/mix-engagement/10').json()['comments'] == []


def test_multiple_browsers_aggregate_without_stacking_retries(client):
    first, second = uuid4(), uuid4()
    assert client.post('/mix-engagement/10', json=submission(first, rating=4, comment='')).status_code == 201
    assert client.post('/mix-engagement/10', json=submission(first, rating=5, comment='')).status_code == 201
    result = client.post('/mix-engagement/10', json=submission(second, rating=3, comment='')).json()
    assert result['rating_count'] == 2 and result['average_rating'] == 4


@pytest.mark.parametrize('mix_id', [11, 12, 999])
def test_private_unlisted_test_and_missing_mixes_reject_engagement(client, mix_id):
    assert client.get(f'/mix-engagement/{mix_id}').status_code == 404
    assert client.post(f'/mix-engagement/{mix_id}', json=submission(uuid4())).status_code == 404


@pytest.mark.parametrize('changes', [
    {'rating': 0, 'comment': ''}, {'rating': 6, 'comment': ''}, {'rating': None, 'comment': 'a'},
    {'rating': None, 'comment': ''}, {'name': 'n' * 41}, {'comment': 'c' * 601}, {'visitor_id': 'not-a-uuid'},
])
def test_submission_validation(client, changes):
    assert client.post('/mix-engagement/10', json=submission(uuid4(), **changes)).status_code == 422


def test_honeypot_does_not_write_and_body_is_bounded(client):
    response = client.post('/mix-engagement/10', json=submission(uuid4(), website='spam.example'))
    assert response.status_code == 201
    assert client.get('/mix-engagement/10').json()['rating_count'] == 0
    assert client.post('/mix-engagement/10', content=b'x' * 8001).status_code == 413
