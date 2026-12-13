#!/usr/bin/env python3
"""Command-line client for the SumiMail HTTP API."""

import argparse
import json
import os
import sys
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


EXPIRY = {'1h': 3_600_000, '1d': 86_400_000, '7d': 604_800_000, 'permanent': 0}


class ApiError(Exception):
    def __init__(self, status, message, retry_after=0):
        super().__init__(f'HTTP {status}: {message}')
        self.status = status
        self.retry_after = retry_after


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Client:
    def __init__(self, url, key):
        parsed = urlsplit(url)
        local = parsed.hostname in ('localhost', '127.0.0.1', '::1')
        if (not parsed.hostname or parsed.username is not None or parsed.path not in ('', '/')
                or parsed.query or parsed.fragment
                or not (parsed.scheme == 'https' or parsed.scheme == 'http' and local)):
            raise ValueError('SUMIMAIL_URL must be an HTTPS origin or a local HTTP origin')
        self.url = url.rstrip('/') + '/api'
        self.key = key
        self.opener = build_opener(NoRedirect())

    def request(self, path, method='GET', data=None, etag=None, timeout=30):
        headers = {'X-API-Key': self.key, 'Accept': 'application/json'}
        if etag:
            headers['If-None-Match'] = etag
        body = None
        if data is not None:
            headers['Content-Type'] = 'application/json'
            body = json.dumps(data).encode('utf-8')
        request = Request(self.url + path, data=body, method=method, headers=headers)
        try:
            with self.opener.open(request, timeout=timeout) as response:
                return json.load(response), response.headers.get('ETag')
        except HTTPError as error:
            with error:
                if error.code == 304:
                    return None, error.headers.get('ETag', etag)
                try:
                    message = json.load(error).get('error') or error.reason
                except (ValueError, AttributeError):
                    message = error.reason
                retry = error.headers.get('Retry-After', '')
                raise ApiError(error.code, message, int(retry) if retry.isascii() and retry.isdigit() else 0) from None

    def download_eml(self, mailbox, message, output):
        path = '/v2/emails/' + quote(mailbox, safe='') + '/messages/' + quote(message, safe='') + '/original'
        request = Request(self.url + path, headers={'X-API-Key': self.key, 'Accept': 'message/rfc822'})
        try:
            with self.opener.open(request, timeout=30) as response:
                data = response.read(5 * 1024 * 1024 + 1)
        except HTTPError as error:
            with error:
                raise ApiError(error.code, error.reason) from None
        if len(data) > 5 * 1024 * 1024:
            raise ValueError('EML exceeds the download limit')
        Path(output).write_bytes(data)
        return {'file': output, 'bytes': len(data)}

    def wait(self, mailbox, after, seconds):
        expires = time.monotonic() + seconds
        polling = False
        etag = None
        while (remaining := expires - time.monotonic()) > 0:
            started = time.monotonic()
            query = {'after': after}
            if polling or remaining < 2:
                path = '/v2/otp/' + mailbox
            else:
                path = '/v2/emails/' + mailbox + '/wait'
                query['timeout'] = min(25, int(remaining - 1))
            pause = 1
            try:
                result, etag = self.request(path + '?' + urlencode(query), etag=etag, timeout=min(30, remaining))
                if result and (result.get('otp') or result.get('verifyLink')):
                    return result
                # ETag mode can return an empty long-poll response in under a second.
                if 'timeout' in query:
                    polling = time.monotonic() - started < 1.5 and query['timeout'] > 1
                    etag = None
            except ApiError as error:
                if 'timeout' in query and error.status in (404, 405, 501, 503):
                    polling = True
                    continue
                if error.status not in (408, 429, 500, 502, 503, 504):
                    raise
                pause = max(pause, error.retry_after)
            except (TimeoutError, URLError):
                pass
            pause = min(pause - (time.monotonic() - started), expires - time.monotonic())
            if pause > 0:
                time.sleep(pause)
        raise TimeoutError('No new code or verification link before the wait deadline')


def integer_between(minimum, maximum):
    def parse(value):
        number = int(value)
        if not minimum <= number <= maximum:
            raise argparse.ArgumentTypeError(f'expected an integer from {minimum} to {maximum}')
        return number
    return parse


def parser():
    cli = argparse.ArgumentParser(description=__doc__)
    commands = cli.add_subparsers(dest='command', required=True)
    create = commands.add_parser('create', help='create one mailbox')
    create.add_argument('--name', default='')
    batch = commands.add_parser('batch', help='create up to 50 mailboxes atomically')
    batch.add_argument('count', type=integer_between(1, 50))
    batch.add_argument('--prefix', default='')
    for command in (create, batch):
        command.add_argument('--domain', required=True)
        command.add_argument('--expiry', choices=EXPIRY, help='defaults to the site setting')
    otp = commands.add_parser('otp', help='fetch the latest code or verification link')
    wait = commands.add_parser('wait', help='wait for a code or verification link')
    wait.add_argument('--timeout', type=integer_between(1, 86_400), default=60, help='overall timeout in seconds')
    for command in (otp, wait):
        command.add_argument('id')
        command.add_argument('--after', type=integer_between(0, 2**53 - 1), default=0, help='exclusive Unix time in milliseconds')
    feed = commands.add_parser('feed', help='list unread mail')
    feed.add_argument('--limit', type=integer_between(1, 100), default=50)
    feed.add_argument('--cursor')
    commands.add_parser('list', help='list active mailboxes')
    delete = commands.add_parser('delete', help='delete mailboxes and their mail')
    delete.add_argument('ids', nargs='+')
    delete.add_argument('--force-protected', '--force-permanent', dest='force_permanent',
                        action='store_true', help='also delete permanent and favorite mailboxes')
    extend = commands.add_parser('extend', help='extend one to 50 mailboxes')
    extend.add_argument('ids', nargs='+')
    extend.add_argument('--expiry', choices=EXPIRY, default='1d')
    favorite = commands.add_parser('favorite', help='protect a mailbox as a favorite')
    favorite.add_argument('id')
    favorite.add_argument('--remove', action='store_true')
    trash = commands.add_parser('trash', help='list messages in the trash')
    trash.add_argument('--cursor')
    restore = commands.add_parser('restore', help='restore a message from trash')
    restore.add_argument('id')
    eml = commands.add_parser('download-eml', help='download a message as raw or reconstructed EML')
    eml.add_argument('mailbox_id')
    eml.add_argument('message_id')
    eml.add_argument('--output', '-o', required=True)
    return cli


def execute(client, args):
    if args.command in ('create', 'batch'):
        options = {'domain': args.domain}
        if args.expiry:
            options['expiryTime'] = EXPIRY[args.expiry]
        if args.command == 'create':
            return client.request('/emails/generate', 'POST', {**options, 'name': args.name})[0]
        emails = [{**options, 'name': f'{args.prefix}-{index:02d}' if args.prefix else ''}
                  for index in range(1, args.count + 1)]
        return client.request('/v2/emails/batch', 'POST', {'emails': emails})[0]
    if args.command in ('wait', 'otp'):
        mailbox = quote(args.id, safe='')
        if args.command == 'wait':
            return client.wait(mailbox, args.after, args.timeout)
        return client.request(f'/v2/otp/{mailbox}?after={args.after}')[0]
    if args.command == 'feed':
        query = {'unread': '1', 'limit': args.limit}
        if args.cursor:
            query['cursor'] = args.cursor
        return client.request('/v2/feed?' + urlencode(query))[0]
    if args.command == 'list':
        return client.request('/v2/mailboxes')[0]
    if args.command == 'extend':
        if len(args.ids) > 50:
            raise ValueError('extend accepts up to 50 mailbox IDs per request')
        return client.request('/v2/emails/batch-extend', 'POST', {'ids': args.ids, 'extendMs': EXPIRY[args.expiry]})[0]
    if args.command == 'favorite':
        return client.request('/v2/emails/' + quote(args.id, safe=''), 'PATCH', {'favorite': not args.remove})[0]
    if args.command == 'trash':
        path = '/v2/trash' + ('?' + urlencode({'cursor': args.cursor}) if args.cursor else '')
        return client.request(path)[0]
    if args.command == 'restore':
        return client.request('/v2/trash/' + quote(args.id, safe='') + '/restore', 'POST')[0]
    if args.command == 'download-eml':
        return client.download_eml(args.mailbox_id, args.message_id, args.output)
    if len(args.ids) > 50:
        raise ValueError('delete accepts up to 50 mailbox IDs per request')
    return client.request('/v2/emails/batch-delete', 'POST', {'ids': args.ids, 'forcePermanent': args.force_permanent})[0]


def main():
    args = parser().parse_args()
    key = os.getenv('SUMIMAIL_API_KEY') or os.getenv('MOEMAIL_API_KEY')
    if not key:
        print('Set SUMIMAIL_API_KEY or MOEMAIL_API_KEY', file=sys.stderr)
        return 2
    try:
        client = Client(os.getenv('SUMIMAIL_URL') or 'https://115611.xyz', key)
        result = execute(client, args)
        print(json.dumps(result))
        return 3 if args.command == 'delete' and result.get('protectedIds') else 0
    except TimeoutError as error:
        print(f'sumimail: {error}', file=sys.stderr)
        return 4
    except (ApiError, URLError, ValueError, OSError) as error:
        print(f'sumimail: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
