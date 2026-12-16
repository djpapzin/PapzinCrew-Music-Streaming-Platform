"""Ops probes for the downloads-on release. A global 503 is policy drift.
Use trusted origin bases and public numeric IDs only.
"""
import json
import re
import subprocess
import sys
from urllib.parse import urlsplit


def check(ok):
    if not ok:
        raise RuntimeError('Probe failed')


def curl(url, *args):
    result = subprocess.run(['curl', '-qs', '--max-time', '20', '--proto-redir', '=https',
                             *args, url], capture_output=True)
    check(result.returncode == 0)
    return result.stdout


def metadata(url):
    return json.loads(curl(url, '-f', '--max-filesize', '1048576'))


def headers(url, head, expected=206):
    args = ['-L', '-r', '0-1023', '-D', '-', '-o', '/dev/null', '-w', '%{size_download}']
    args += ['-I'] if head else ['--max-filesize', '1024']
    raw = curl(url, *args)
    block, size = raw.rsplit(b'\r\n\r\n', 1)
    final = block.split(b'\r\n\r\n')[-1].lower()
    check(int(final.split()[1]) == expected)
    if expected == 206:
        match = re.search(br'(?m)^content-range: *bytes 0-1023/([0-9]+)\r?$', final)
        check(match and int(match[1]) >= 1024 and b'\ncontent-type: audio/' in final)
        check(head or int(size) == 1024)
    return final


def probe(api, audio, ident, version, policy):
    check(re.fullmatch('[1-9][0-9]*', ident) and re.fullmatch('[0-9a-f]{24}', version))
    check(policy in ('yes', 'no', 'stale'))
    check(metadata(api + '/ready')['database']['reachable'] is True)
    check(metadata(api + '/tracks/catalog-summary')['total_tracks'] > 0)
    path = '/tracks/' + ident
    row = metadata(api + path)
    check(row['id'] == int(ident) and (row['availability'] or 'public') == 'public')
    cached = path + '/cached/' + version
    if policy == 'stale':
        headers(audio + cached, True, 404)
        check(not row['cached_audio_url'] or urlsplit(row['cached_audio_url']).path != cached)
    else:
        check(row['allow_downloads'] == policy and urlsplit(row['cached_audio_url']).path == cached)
        headers(audio + cached, False)
        reply = headers(audio + cached + '?download=1', True, 206 if policy == 'yes' else 404)
        if policy == 'yes':
            check(b'\ncontent-disposition: attachment' in reply)
    headers(api + path + '/stream', True)
    print('PASS', policy)


if __name__ == '__main__':
    try:
        probe(*sys.argv[1:])
    except Exception:
        raise SystemExit('Probe failed. Stop and investigate privately.') from None
