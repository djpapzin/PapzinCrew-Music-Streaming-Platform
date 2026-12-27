"""Seed a public mix from a local copy after matching its B2 size and MD5 ETag.

No audio is downloaded and no Backblaze object is written or deleted.
Run manually with the existing backend environment, --mix-id ID --file PATH.
"""
import argparse
import fcntl
import hashlib
import json
import os
import shutil
import mimetypes
from urllib.parse import urlparse, unquote
from pathlib import Path
from app.db.database import SessionLocal
from app.models.models import Mix
from app.services.audio_cache import capacity_bytes, directory, version
from app.services.b2_storage import B2Storage


def source_key(source, storage):
    """Resolve only this account's configured S3 or native B2 bucket URL."""
    origin = urlparse(source or '')
    endpoint = urlparse(storage.endpoint_url or '')
    if origin.scheme != 'https' or origin.username or origin.password or origin.port or origin.query or origin.fragment:
        return None
    bucket = storage.bucket or ''
    prefix = '/' + bucket + '/'
    if origin.netloc == endpoint.netloc and origin.path.startswith(prefix):
        return unquote(origin.path[len(prefix):]) or None
    # B2 native download hosts use the cluster number from the S3 endpoint.
    cluster = (endpoint.hostname or '').split('.')[1].split('-')[-1] if (endpoint.hostname or '').startswith('s3.') else ''
    native_prefix = '/file/' + bucket + '/'
    if cluster.isdigit() and origin.netloc == 'f' + cluster + '.backblazeb2.com' and origin.path.startswith(native_prefix):
        return unquote(origin.path[len(native_prefix):]) or None
    return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--mix-id', required=True, type=int)
    parser.add_argument('--file', required=True, type=Path)
    parser.add_argument('--metadata-source', choices=('head', 'listing'), default='head',
                        help='Use authorized object-list metadata to verify an existing backup when HEAD is capped; never downloads audio')
    parser.add_argument('--reviewed-unlisted', action='store_true',
                        help='Prepare a checked unlisted mix before release; does not publish or expose it')
    args = parser.parse_args()
    with SessionLocal() as db:
        mix = db.query(Mix).filter(Mix.id == args.mix_id).first()
        if not mix or ((mix.availability or 'public') != 'public' and
                       not (args.reviewed_unlisted and mix.availability == 'unlisted')):
            raise SystemExit('Only public mixes or explicitly reviewed unlisted mixes may be cached')
        source = mix.file_path
    storage = B2Storage()
    key = source_key(source, storage)
    if not storage.s3 or key is None:
        raise SystemExit('Source must be in the existing Backblaze bucket')
    size = args.file.stat().st_size
    sha = hashlib.sha256(); md5 = hashlib.md5()
    with args.file.open('rb') as audio:
        for chunk in iter(lambda: audio.read(1024*1024), b''):
            sha.update(chunk); md5.update(chunk)
    if args.metadata_source == 'listing':
        listing = storage.s3.list_objects_v2(Bucket=storage.bucket, Prefix=key, MaxKeys=2)
        matches = [item for item in listing.get('Contents', []) if item.get('Key') == key]
        if len(matches) != 1:
            raise SystemExit('Exact source object metadata unavailable; cache unchanged')
        item = matches[0]
        head = {'ContentLength': item['Size'], 'ETag': item['ETag'],
                'ContentType': mimetypes.guess_type(key)[0] or 'application/octet-stream'}
    else:
        head = storage.s3.head_object(Bucket=storage.bucket, Key=key)
    if head['ContentLength'] != size or head['ETag'].strip('"') != md5.hexdigest():
        raise SystemExit('Local copy does not match B2 exactly; cache unchanged')
    root = directory(); root.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (root/'seed.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        manifest = root/'manifest.json'
        if not os.path.lexists(manifest) and any(root.glob('*.audio')):
            raise SystemExit('Recover missing manifest before seeding')
        data = json.loads(manifest.read_text()) if os.path.lexists(manifest) else {}
        occupied = sum(p.stat().st_size for p in root.glob('*.audio'))
        target = root/(sha.hexdigest()+'.audio')
        capacity = capacity_bytes()
        if not target.exists():
            if occupied+size > capacity or shutil.disk_usage(root).free-size < 15_000_000_000:
                raise SystemExit('Cache disk safety limit reached')
            temporary = target.with_suffix('.part')
            with args.file.open('rb') as audio, temporary.open('wb') as output:
                os.chmod(temporary,0o600); shutil.copyfileobj(audio,output)
                output.flush(); os.fsync(output.fileno())
            copied = hashlib.sha256()
            with temporary.open('rb') as audio:
                for chunk in iter(lambda: audio.read(1024*1024), b''):
                    copied.update(chunk)
            if copied.hexdigest() != sha.hexdigest():
                temporary.unlink(); raise SystemExit('Copy verification failed')
            temporary.replace(target)
        else:
            existing = hashlib.sha256()
            with target.open('rb') as audio:
                for chunk in iter(lambda: audio.read(1024*1024), b''):
                    existing.update(chunk)
            if existing.hexdigest() != sha.hexdigest():
                raise SystemExit('Existing cached file failed verification; cache unchanged')
        data[str(args.mix_id)] = {'version':version(source),'sha256':sha.hexdigest(),
                                 'size':size,'content_type':head.get('ContentType','audio/mp4')}
        temporary = manifest.with_suffix('.tmp')
        with temporary.open('w') as output:
            os.chmod(temporary,0o600); json.dump(data,output); output.flush(); os.fsync(output.fileno())
        temporary.replace(manifest)
    print(json.dumps({'mix':args.mix_id,'bytes':size,'verified_identical_to_b2':True}))


if __name__ == '__main__':
    main()
