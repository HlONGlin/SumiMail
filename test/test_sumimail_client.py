import json
import os
from pathlib import Path
import subprocess
import sys
import threading
from tempfile import TemporaryDirectory
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit


SCRIPT = Path(__file__).resolve().parents[1] / 'clients' / 'sumimail.py'
KEY = 'mk_local_fixture'
EMPTY = {'otp': None, 'verifyLink': None, 'from': None, 'receivedAt': None}
CODE = {**EMPTY, 'otp': '849217', 'receivedAt': 12345}
EML = b'Subject: Fixture\r\n\r\nRaw sample\r\n'


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def send_json(self, body, status=200, headers=None):
        self.send_response(status)
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if body is not None:
            self.wfile.write(json.dumps(body).encode())

    def do_GET(self):
        request = urlsplit(self.path)
        query = parse_qs(request.query)
        tag = self.headers.get('If-None-Match')
        self.server.calls.append((self.path, tag, self.headers.get('X-API-Key')))
        if self.headers.get('X-API-Key') != KEY:
            return self.send_json({'error': 'Invalid API key'}, 401)
        if request.path == '/api/v2/emails/id/wait' and query.get('after') == ['1000']:
            return self.send_json(CODE)
        if request.path == '/api/v2/emails/fallback/wait':
            return self.send_json({'error': 'Wait unavailable'}, 503)
        if request.path in ('/api/v2/otp/fallback', '/api/v2/otp/timeout'):
            etag = {'ETag': '"pending"'}
            if tag == '"pending"':
                self.server.conditionals += 1
                if request.path.endswith('/fallback') and self.server.conditionals > 1:
                    return self.send_json(CODE)
                return self.send_json(None, 304, etag)
            return self.send_json(EMPTY, headers=etag)
        if request.path == '/api/v2/otp/redirect':
            return self.send_json({'error': 'Unexpected redirect'}, 302, {'Location': '/unexpected'})
        if request.path == '/api/v2/otp/id':
            return self.send_json(CODE)
        if request.path == '/api/v2/feed' and query.get('unread') == ['1']:
            return self.send_json({'messages': [CODE]})
        if request.path == '/api/v2/mailboxes':
            return self.send_json({'mailboxes': [{'id': 'id'}]})
        if request.path == '/api/v2/trash':
            return self.send_json({'messages': [{'id': 'message'}]})
        if request.path == '/api/v2/emails/id/messages/message/original':
            self.send_response(200)
            self.end_headers()
            return self.wfile.write(EML)
        self.send_json({'error': 'Not found'}, 404)

    def do_POST(self):
        if self.headers.get('X-API-Key') != KEY:
            return self.send_json({'error': 'Invalid API key'}, 401)
        body = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0))) or b'null')
        if self.path == '/api/v2/emails/batch-extend':
            return self.send_json(body)
        if self.path == '/api/v2/trash/message/restore':
            return self.send_json({'success': True})
        if self.path == '/api/emails/generate':
            if body['domain'] != 'test.example':
                return self.send_json({'error': 'Invalid domain'}, 400)
            return self.send_json({'id': 'id', 'email': body['name'] + '@' + body['domain'], 'expiry': body['expiryTime']})
        if self.path == '/api/v2/emails/batch':
            return self.send_json({'emails': body['emails']})
        if self.path == '/api/v2/emails/batch-delete':
            protected = not body['forcePermanent']
            return self.send_json({'deletedIds': [] if protected else body['ids'], 'protectedIds': body['ids'] if protected else []})
        self.send_json({'error': 'Not found'}, 404)

    def do_PATCH(self):
        if self.path == '/api/v2/emails/id' and self.headers.get('X-API-Key') == KEY:
            return self.send_json(json.loads(self.rfile.read(int(self.headers['Content-Length']))))
        self.send_json({'error': 'Not found'}, 404)


class SmokeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.thread.join()
        cls.server.server_close()

    def setUp(self):
        self.server.calls = []
        self.server.conditionals = 0

    def cli(self, *args, status=0, legacy_key=False):
        env = {**os.environ, 'SUMIMAIL_URL': f'http://127.0.0.1:{self.server.server_port}',
               'SUMIMAIL_API_KEY': '' if legacy_key else KEY, 'MOEMAIL_API_KEY': KEY}
        result = subprocess.run([sys.executable, str(SCRIPT), *args], env=env, capture_output=True, text=True, timeout=12)
        self.assertEqual(result.returncode, status, result.stderr)
        return json.loads(result.stdout) if result.stdout else result.stderr

    def test_create_and_batch(self):
        single = self.cli('create', '--domain', 'test.example', '--name', "test'name", '--expiry', '1h')
        self.assertEqual(single, {'id': 'id', 'email': "test'name@test.example", 'expiry': 3_600_000})
        batch = self.cli('batch', '2', '--domain', 'test.example', '--prefix', 'run', legacy_key=True)
        self.assertEqual([box['name'] for box in batch['emails']], ['run-01', 'run-02'])

    def test_wait_and_otp(self):
        self.assertEqual(self.cli('wait', 'id', '--after', '1000', '--timeout', '5'), CODE)
        self.assertEqual(self.cli('otp', 'id'), CODE)

    def test_wait_fallback_with_etag_and_timeout(self):
        self.assertEqual(self.cli('wait', 'fallback', '--timeout', '7'), CODE)
        self.assertGreaterEqual(self.server.conditionals, 2)
        self.assertIn('before the wait deadline', self.cli('wait', 'timeout', '--timeout', '2', status=4))

    def test_list_feed_and_protected_delete(self):
        self.assertEqual(self.cli('list')['mailboxes'], [{'id': 'id'}])
        self.assertEqual(self.cli('feed')['messages'], [CODE])
        self.assertEqual(self.cli('delete', 'id', status=3)['protectedIds'], ['id'])
        self.assertEqual(self.cli('delete', 'id', '--force-permanent')['deletedIds'], ['id'])

    def test_invalid_domain_and_safe_redirect(self):
        self.assertIn('HTTP 400: Invalid domain', self.cli('create', '--domain', 'invalid', status=1))
        self.assertIn('HTTP 302', self.cli('otp', 'redirect', status=1))
        self.assertEqual([path for path, _, _ in self.server.calls], ['/api/v2/otp/redirect?after=0'])

    def test_mailbox_management_and_eml(self):
        self.assertEqual(self.cli('extend', 'id', '--expiry', 'permanent'), {'ids': ['id'], 'extendMs': 0})
        self.assertEqual(self.cli('favorite', 'id'), {'favorite': True})
        self.assertEqual(self.cli('favorite', 'id', '--remove'), {'favorite': False})
        self.assertEqual(self.cli('trash'), {'messages': [{'id': 'message'}]})
        self.assertEqual(self.cli('restore', 'message'), {'success': True})
        with TemporaryDirectory() as directory:
            out = Path(directory) / 'original message.eml'
            self.assertEqual(self.cli('download-eml', 'id', 'message', '-o', str(out))['bytes'], len(EML))
            self.assertEqual(out.read_bytes(), EML)


if __name__ == '__main__':
    unittest.main()
