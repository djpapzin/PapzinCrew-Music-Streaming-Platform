"""Moderated ratings and comments for public, non-test mixes."""
import fcntl
import hashlib
import json
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field, ValidationError, field_validator, model_validator
from sqlalchemy.orm import Session

from ..db.database import get_db
from ..models.models import Mix, User
from ..security import get_current_user
from ..rate_limit import get_client_subject, rate_limiter
from ..services.release_reviews import is_test, snapshot
from .admin import require_admin_api_key

router = APIRouter(tags=['mix engagement'])


def directory() -> Path:
    return Path(os.getenv('MIX_ENGAGEMENT_DIR', '/var/lib/papzincrew/mix-engagement'))


def _get_db_dyn():
    db_or_gen = get_db()
    if hasattr(db_or_gen, '__next__'):
        yield from db_or_gen
        return
    try:
        yield db_or_gen
    finally:
        if db_or_gen is not None:
            db_or_gen.close()


def _eligible_mix(db: Session, mix_id: int) -> Mix:
    mix = db.query(Mix).filter(Mix.id == mix_id).first()
    if not mix or mix.availability != 'public' or is_test(snapshot(mix)):
        raise HTTPException(404, 'This mix is not available for ratings or comments.')
    return mix


def _visitor_key(visitor_id: UUID) -> str:
    return hashlib.sha256(str(visitor_id).encode()).hexdigest()


def _path(mix_id: int) -> Path:
    return directory() / f'{mix_id}.json'


def _read(path: Path) -> dict:
    if not path.exists():
        return {'ratings': {}, 'comments': []}
    try:
        data = json.loads(path.read_text())
        if not isinstance(data, dict) or not isinstance(data.get('ratings'), dict) or not isinstance(data.get('comments'), list):
            raise ValueError('invalid engagement record')
        return data
    except (OSError, ValueError):
        raise HTTPException(503, 'Mix feedback is temporarily unavailable. Please try again later.')


def _write(path: Path, data: dict) -> None:
    fd, name = tempfile.mkstemp(prefix=f'.{path.stem}-', dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w') as file:
            json.dump(data, file, ensure_ascii=False)
            file.flush()
            os.fsync(file.fileno())
        os.replace(name, path)
        directory_fd = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        Path(name).unlink(missing_ok=True)


def _public(data: dict, visitor_id: UUID | None = None) -> dict:
    ratings = data.get('ratings', {})
    values = [int(row['rating']) for row in ratings.values()]
    comments = [
        {key: row.get(key) for key in ('id', 'name', 'comment', 'created_at')}
        for row in data.get('comments', []) if row.get('status') == 'published' and 'second' not in row
    ]
    comments.sort(key=lambda row: row.get('created_at') or '', reverse=True)
    visitor = ratings.get(_visitor_key(visitor_id), {}) if visitor_id else {}
    return {
        'rating_count': len(values),
        'average_rating': round(sum(values) / len(values), 1) if values else None,
        'viewer_rating': visitor.get('rating'),
        'comments': comments[:50],
    }


class EngagementSubmission(BaseModel):
    visitor_id: UUID
    rating: int | None = Field(default=None, ge=1, le=5)
    comment: str = Field(default='', max_length=600)
    name: str = Field(default='', max_length=40)
    website: str = Field(default='', max_length=200)

    @field_validator('comment', 'name')
    @classmethod
    def trim(cls, value: str) -> str:
        return value.strip()

    @model_validator(mode='after')
    def has_feedback(self):
        if self.rating is None and len(self.comment) < 3:
            raise ValueError('Choose a rating or write a comment.')
        if self.comment and len(self.comment) < 3:
            raise ValueError('Comments must be at least 3 characters.')
        return self


@router.get('/mix-engagement/{mix_id}')
def get_engagement(mix_id: int, visitor_id: UUID | None = None, db: Session = Depends(_get_db_dyn)):
    _eligible_mix(db, mix_id)
    root = directory()
    if not root.exists():
        return _public({'ratings': {}, 'comments': []}, visitor_id)
    with (root / 'engagement.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_SH)
        return _public(_read(_path(mix_id)), visitor_id)


@router.post('/mix-engagement/{mix_id}', status_code=201)
async def submit_engagement(mix_id: int, request: Request, db: Session = Depends(_get_db_dyn)):
    _eligible_mix(db, mix_id)
    raw = bytearray()
    async for chunk in request.stream():
        raw.extend(chunk)
        if len(raw) > 8000:
            raise HTTPException(413, 'Rating or comment is too large.')
    try:
        submission = EngagementSubmission.model_validate_json(bytes(raw))
    except ValidationError:
        raise HTTPException(422, 'Choose 1–5 stars or add a comment of 3–600 characters. Name is optional.')
    if submission.website:
        return {'accepted': True, 'comment_status': 'pending'}
    rate_limiter.hit('mix-engagement', get_client_subject(request), 20, 3600)
    root = directory()
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    visitor = _visitor_key(submission.visitor_id)
    now = datetime.now(timezone.utc).isoformat()
    with (root / 'engagement.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        path = _path(mix_id)
        data = _read(path)
        ratings = data['ratings']
        if submission.rating is not None:
            if visitor not in ratings and len(ratings) >= 5000:
                raise HTTPException(503, 'This mix has reached its current rating capacity.')
            ratings[visitor] = {'rating': submission.rating, 'updated_at': now}
        comment_status = None
        if submission.comment:
            existing = next((row for row in data['comments'] if 'second' not in row and row.get('visitor') == visitor and row.get('status') == 'pending'), None)
            if existing:
                existing.update(comment=submission.comment, name=submission.name, updated_at=now)
            else:
                if any('second' not in row and row.get('visitor') == visitor and row.get('status') == 'published' for row in data['comments']):
                    raise HTTPException(409, 'This browser already has a published comment on this mix.')
                if len(data['comments']) >= 1000:
                    raise HTTPException(503, 'Comments are temporarily full for this mix.')
                data['comments'].append({'id': str(uuid4()), 'visitor': visitor, 'name': submission.name,
                                         'comment': submission.comment, 'status': 'pending', 'created_at': now})
            comment_status = 'pending'
        data['updated_at'] = now
        _write(path, data)
        result = _public(data, submission.visitor_id)
    return {'accepted': True, 'comment_status': comment_status, **result}


@router.get('/admin/mix-engagement', dependencies=[Depends(require_admin_api_key)])
def admin_engagement():
    root = directory()
    if not root.exists():
        return {'comments': []}
    with (root / 'engagement.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_SH)
        rows = []
        for path in root.glob('*.json'):
            if not path.stem.isdigit():
                continue
            data = _read(path)
            rows.extend({key: row.get(key) for key in ('id', 'name', 'comment', 'status', 'created_at', 'updated_at', 'second')}
                        | {'mix_id': int(path.stem)} for row in data['comments'])
    rows.sort(key=lambda row: row.get('created_at') or '', reverse=True)
    return {'comments': rows[:500]}


class CommentModeration(BaseModel):
    status: Literal['pending', 'published', 'hidden', 'removed']


@router.patch('/admin/mix-engagement/{mix_id}/{comment_id}', dependencies=[Depends(require_admin_api_key)])
def moderate_comment(mix_id: int, comment_id: UUID, change: CommentModeration):
    root = directory()
    if not root.exists():
        raise HTTPException(404, 'Comment not found.')
    with (root / 'engagement.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        path = _path(mix_id)
        data = _read(path)
        comment = next((row for row in data['comments'] if row.get('id') == str(comment_id)), None)
        if not comment:
            raise HTTPException(404, 'Comment not found.')
        comment['status'] = change.status
        comment['updated_at'] = datetime.now(timezone.utc).isoformat()
        _write(path, data)
    return {'comment': {key: comment.get(key) for key in ('id', 'name', 'comment', 'status', 'created_at', 'updated_at', 'second')}
            | {'mix_id': mix_id}}


# Opt in only on an isolated backend until this release is separately approved.
# One account vote per 30-second segment; one moderated comment per segment/account.
MOMENT_WINDOW = 30


def _moment_mix(db: Session, mix_id: int) -> Mix:
    if os.getenv('MIX_MOMENTS_ENABLED') != '1' or mix_id != 68:
        raise HTTPException(404, 'Mix moments are not available.')
    mix = _eligible_mix(db, mix_id)
    if not mix.duration_seconds or mix.duration_seconds <= 0:
        raise HTTPException(404, 'Mix moments are not available.')
    return mix


def _bucket(second: int, duration: int) -> int:
    return min(second, duration - 1) // MOMENT_WINDOW * MOMENT_WINDOW


def _moments(data: dict, duration: int) -> dict:
    windows = {}
    for row in data.get('moment_votes', {}).values():
        second = row['second']
        if not 0 <= second <= duration:
            continue
        key = _bucket(second, duration)
        counts = windows.setdefault(key, {'start': key, 'up': 0, 'down': 0})
        counts[row['vote']] += 1
    comments = [
        {key: row[key] for key in ('id', 'comment', 'second')}
        for row in data['comments']
        if row.get('status') == 'published' and 'second' in row and 0 <= row['second'] <= duration
    ]
    return {'duration': duration, 'window': MOMENT_WINDOW,
            'windows': sorted(windows.values(), key=lambda row: row['start']),
            'comments': sorted(comments, key=lambda row: (row['second'], row['id']))[:100]}


@router.get('/mix-engagement/{mix_id}/moments')
def get_moments(mix_id: int, db: Session = Depends(_get_db_dyn)):
    mix = _moment_mix(db, mix_id)
    # Atomic replacement means a read sees a complete old or new snapshot.
    return _moments(_read(_path(mix_id)), mix.duration_seconds)


class MomentSubmission(BaseModel):
    second: int = Field(ge=0, strict=True)
    vote: Literal['up', 'down'] | None = None
    comment: str = Field(default='', max_length=600)

    @model_validator(mode='after')
    def validate_action(self):
        self.comment = self.comment.strip()
        if (self.vote is not None and self.comment) or (self.vote is None and len(self.comment) < 3):
            raise ValueError('Choose a vote or enter a 3–600 character comment.')
        return self


@router.post('/mix-engagement/{mix_id}/moments', status_code=201)
async def submit_moment(mix_id: int, request: Request,
                        db: Session = Depends(_get_db_dyn), user: User = Depends(get_current_user)):
    mix = _moment_mix(db, mix_id)
    raw = bytearray()
    async for chunk in request.stream():
        raw.extend(chunk)
        if len(raw) > 4000:
            raise HTTPException(413, 'Moment feedback is too large.')
    try:
        item = MomentSubmission.model_validate_json(bytes(raw))
    except ValidationError:
        raise HTTPException(422, 'Choose a reaction or enter a 3–600 character comment.')
    if item.second > mix.duration_seconds:
        raise HTTPException(422, 'Choose a timestamp within this mix.')
    rate_limiter.hit('mix-moments-account', str(user.id), 20, 3600)
    rate_limiter.hit('mix-moments-client', get_client_subject(request), 60, 3600)
    # Stored only in the private moderation file and never returned by any response.
    account = hashlib.sha256(f'moment-account:{user.id}'.encode()).hexdigest()
    key = f'{account}:{_bucket(item.second, mix.duration_seconds)}'
    root = directory()
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    now = datetime.now(timezone.utc).isoformat()
    with (root / 'engagement.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        path = _path(mix_id)
        data = _read(path)
        if item.vote is not None:
            votes = data.setdefault('moment_votes', {})
            if key not in votes and len(votes) >= 5000:
                raise HTTPException(503, 'Moment reactions are full for this mix.')
            votes[key] = {'second': item.second, 'vote': item.vote}
        else:
            existing = next((row for row in data['comments'] if row.get('moment_key') == key), None)
            if existing:
                if existing.get('status') != 'pending':
                    raise HTTPException(409, 'You already sent a reviewed comment for this part of the mix.')
                existing.update(second=item.second, comment=item.comment, updated_at=now)
            else:
                if len(data['comments']) >= 1000:
                    raise HTTPException(503, 'Comments are temporarily full for this mix.')
                data['comments'].append({
                    'id': str(uuid4()), 'moment_key': key, 'second': item.second, 'comment': item.comment,
                    'name': '', 'status': 'pending', 'created_at': now,
                })
        _write(path, data)
        result = _moments(data, mix.duration_seconds)
    return {**result, 'pending_comment': bool(item.comment)}
