"""Run against the ignored browser_fixture binary, never the installed picker."""

import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time


class Proxy(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(3)
        self.sock.connect(str(home / 'proxy.sock'))


def request(data=None, *, proxy=False, origin=True, expected=200, spoof=False):
    host = 'fixture.test:8445' if proxy else '127.0.0.1:18448'
    conn = Proxy('localhost') if proxy else http.client.HTTPConnection(host, timeout=4)
    headers = {'Content-Type': 'application/json'}
    if proxy or spoof:
        headers.update({'X-Forwarded-Host': 'fixture.test:8445', 'X-Forwarded-Proto': 'https'})
    if origin:
        headers['Origin'] = (('https://' if proxy else 'http://') + host) if origin is True else origin
    try:
        conn.request('GET' if data is None else 'POST', '/settings',
                     None if data is None else json.dumps(data), headers)
        res = conn.getresponse()
        body = res.read()
        assert res.status == expected, (res.status, body[:160])
        if expected == 200:
            assert 'no-store' in res.getheader('Cache-Control', '')
            return json.loads(body)
    finally:
        conn.close()


def await_snapshot(predicate):
    deadline = time.monotonic() + 6
    while time.monotonic() < deadline:
        try:
            # Check the unique socket first; another process may own the TCP port.
            value = request(proxy=True)
            if predicate(value):
                return value
        except (FileNotFoundError, ConnectionRefusedError):
            pass
        if server.poll() is not None:
            raise RuntimeError('fixture exited')
        time.sleep(0.1)
    raise TimeoutError('fixture did not publish the expected snapshot')


def next_revision(events):
    deadline = time.monotonic() + 6
    while time.monotonic() < deadline:
        line = events.readline()
        assert line, 'SSE disconnected'
        if line.strip() == b'event: settings':
            return json.loads(events.readline().split(b':', 1)[1])
    raise TimeoutError('settings event missing')


with tempfile.TemporaryDirectory(prefix='pi-fixture-', dir='/tmp') as tmp:
    home = Path(tmp).resolve()
    (home / '.picker-test').touch()
    (home / 'zmx').mkdir()
    defaults = home / 'defaults.json'
    defaults.write_text('{"promptOffset": 23}')
    server = subprocess.Popen([sys.argv[1], '--ignored', 'browser_fixture', '--nocapture'], env={
        'HOME': str(home), 'TMPDIR': '/tmp', 'ZMX_DIR': str(home / 'zmx'),
        'ZMX_PICKER_HOSTS': '', 'ZMX_WEB_DEFAULTS': str(defaults),
        'PATH': os.environ['PATH'], 'ZMX_HTMX': os.environ['ZMX_HTMX'], 'ZMX_FONT': os.environ['ZMX_FONT'],
    })
    try:
        initial = await_snapshot(lambda v: v['defaults']['promptOffset'] == 23)
        assert request() == initial
        stream = http.client.HTTPConnection('127.0.0.1:18448', timeout=5)
        stream.request('GET', '/events')
        events = stream.getresponse()
        assert events.status == 200 and next_revision(events) == initial['revision']
        change = {'revision': initial['revision'], 'overrides': {'promptOffset': 41}}
        request(change, origin=False, expected=403)
        request(change, origin='https://fixture.test:8446', proxy=True, expected=403)
        request(change, spoof=True, origin='https://fixture.test:8445', expected=403)
        request({**change, 'overrides': {'promptOffset': -1}}, expected=400)
        request({**change, 'overrides': {'afterSend': 'invalid'}}, expected=400)
        request({**change, 'overrides': {'unknown': True}}, expected=400)
        assert request() == initial
        saved = request(change, proxy=True)
        assert saved['effective']['promptOffset'] == 41 and request() == saved
        assert next_revision(events) == saved['revision']
        events.close()
        stream.close()
        request(change, expected=409)
        path = home / '.config/pi-web/settings.json'
        assert json.loads(path.read_text()) == change['overrides']
        path.write_text('{')
        await_snapshot(lambda s: s['error'])
        assert path.read_text() == '{'
        path.write_text('{"promptOffset": 50}')
        edited = await_snapshot(lambda s: s['effective']['promptOffset'] == 50 and not s['error'])
        reset = request({'revision': edited['revision'], 'overrides': {}})
        assert reset['effective']['promptOffset'] == 23
        assert json.loads(path.read_text()) == {}
        # An explicit value equal to the old default must remain pinned.
        request({'revision': reset['revision'], 'overrides': {'promptOffset': 23}})
        defaults.write_text('{"promptOffset": 24}')
        inherited = await_snapshot(lambda s: s['defaults']['promptOffset'] == 24)
        assert inherited['effective']['promptOffset'] == 23
        path.unlink()
        await_snapshot(lambda s: s['effective']['promptOffset'] == 24)
        print('PASS: guarded HTTP + proxy, conflicts, external edits, invalid file, reset', flush=True)
        # No completed message is ever sent. Both links must work from the live frame.
        stream = http.client.HTTPConnection('127.0.0.1:18448', timeout=5)
        stream.request('GET', '/events?id=demo&count=32')
        events = stream.getresponse()
        assert events.status == 200
        for _ in range(40):
            line = events.readline()
            assert line, 'stream ended before preview'
            if line.strip() != b'event: turn':
                continue
            frame = json.loads(events.readline().split(b':', 1)[1])
            if frame['revision'] == 2:
                break
        else:
            raise AssertionError('missing live preview')
        events.close()
        stream.close()
        assert frame['busy'] and '<img ' in frame['preview'] and 'Open demo' in frame['preview']
        assert frame['preview_origin'] == ''
        links = frame['preview_files']
        site = home / 'Agents/artifacts/demo'
        assert links[str(site / 'index.html')]['preview'].startswith('http://127.0.0.1:18449/site/')
        assert frame['surface']['url'] == links[str(site / 'index.html')]['preview']
        assert frame['surface']['session'] == 'fixture-session'
        assert not frame['surface'].get('path') and not frame['surface'].get('file')
        image = links[str(site / 'example image.png')]
        conn = http.client.HTTPConnection('127.0.0.1:18448', timeout=4)
        conn.request('GET', image['url'])
        res = conn.getresponse()
        assert res.status == 200 and res.read() == (site / 'example image.png').read_bytes()
        conn.close()
        print('PASS: streaming signed image and site before completion', flush=True)

        def workspace(device, expected=200, origin='http://127.0.0.1:18448', **fields):
            conn = http.client.HTTPConnection('127.0.0.1:18448', timeout=4)
            try:
                conn.request('POST', '/workspace', json.dumps(dict(device=device, **fields)),
                             {'Content-Type': 'application/json', 'Origin': origin})
                res = conn.getresponse()
                data = res.read()
                assert res.status == expected, (res.status, expected)
                if expected == 200:
                    assert 'no-store' in res.getheader('Cache-Control', '')
                    return json.loads(data)
            finally:
                conn.close()

        a, b = 'a' * 32, 'b' * 32
        media = 'http://127.0.0.1:18448' + image['url']
        media_layout = {'selected': None, 'active': media, 'side': True, 'width': 42, 'paused': []}
        media_site = {'label': 'Image', 'owner': None}
        workspace(a, layout=media_layout, edit={'url': media, 'before': None, 'after': media_site})
        assert workspace(a)['layout'] == media_layout
        workspace(a, layout={**media_layout, 'active': None}, edit={'url': media, 'before': media_site, 'after': None})
        workspace(a, 403, origin='null')
        workspace('../escape', 400)
        url = links[str(site / 'index.html')]['preview']
        record = {'label': 'Demo', 'owner': 'pi:fixture-session'}
        layout = {'selected': record['owner'], 'active': url, 'side': True, 'width': 46, 'paused': [url]}
        edit = {'url': url, 'before': None, 'after': record}
        workspace(a, 400, layout=layout, edit={**edit, 'url': 'https://external.invalid/site/site-x'})
        workspace(a, layout=layout, edit=edit)
        path = home / '.config/pi-web/workspace-v1.json'
        assert path.stat().st_mode & 0o777 == 0o600
        assert workspace(a)['layout'] == layout
        assert workspace(b) == {'sites': {url: record}, 'layout': None}
        pane = {record['owner']: {'url': url, 'width': 49}}
        workspace(a, layout={**layout, 'panes': pane})
        assert workspace(a)['layout']['panes'] == pane
        workspace(a, 400, layout={**layout, 'panes': {'other': {'url': url, 'width': 100}}})
        pinned = {**record, 'owner': None}
        other = {**layout, 'selected': None, 'width': 35, 'side': False, 'paused': []}
        workspace(b, layout=other, edit={'url': url, 'before': record, 'after': pinned})
        workspace(a, 409, layout=layout, edit=edit)
        assert workspace(a) == {'sites': {url: pinned}, 'layout': layout}
        assert workspace(b)['layout'] == other
        def app(**fields):
            return {'url': url, **fields}

        assert workspace(a, app=app()) == {'revision': None, 'value': None}
        version = workspace(a, app=app(value='["violet"]'))['revision']
        assert workspace(b, app=app()) == {'revision': version, 'value': '["violet"]'}
        assert 'violet' not in json.dumps(workspace(a))
        workspace(b, 409, app=app(value='["stale"]'))
        workspace(a, 413, app=app(value='x' * 32769, revision=version))
        workspace(a, 404, app=app(url=url + 'other'))
        workspace(a, 400, app=app(), layout=layout)
        workspace(b, app=app(value='[]', revision=version))
        workspace(b, layout={**other, 'active': None}, edit={'url': url, 'before': pinned, 'after': None})
        assert workspace(a)['layout']['active'] is None and not workspace(a)['layout']['paused']
        assert not workspace(a)['sites']
        workspace(a, 404, app=app())
        workspace(a, layout=layout, edit=edit)
        assert workspace(a, app=app())['value'] is None
        path.write_text('{')
        workspace(a, 503, layout=layout)
        assert path.read_text() == '{'
        path.unlink()
        path.symlink_to(defaults)
        workspace(a, 503)
        path.unlink()
        print('PASS: private registry, shared pins, independent layouts, conflicts, corrupt state and symlinks', flush=True)
        apps = path.with_name('apps.json')
        service = 'http://127.0.0.1:18450'
        service_layout = {**other, 'active': service}
        workspace(a, 409, layout=service_layout)
        apps.write_text(json.dumps({service: 'Counter', 'http://example.invalid:9100': 'Rejected'}))
        workspace(a, layout=service_layout)
        workspace(a, 404, app=app(url=service))
        conn = http.client.HTTPConnection('127.0.0.1:18448', timeout=4)
        conn.request('GET', '/')
        res = conn.getresponse()
        page = res.read()
        policy = res.getheader('Content-Security-Policy')
        assert b'Counter' in page and service in policy
        assert b'Rejected' not in page and 'example.invalid' not in policy
        conn.close()
        apps.unlink()
        workspace(a, 409, layout=service_layout)
        workspace(a, layout={**other, 'active': None})
        print('PASS: local service opt-in, CSP, state isolation and removal', flush=True)
        if '--browser' in sys.argv:
            print('Disposable browser fixture: http://127.0.0.1:18448/  home:', home, flush=True)
            server.wait(timeout=900)
    finally:
        server.terminate()
        server.wait(timeout=5)
