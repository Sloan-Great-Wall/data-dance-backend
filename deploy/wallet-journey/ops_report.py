"""Serve one anonymous report on a systemd socket. The ops API verifies every bearer."""
import base64
import http.client
import json
import re
import socket
import socketserver
import time
from http.server import BaseHTTPRequestHandler
from pathlib import Path

REPORT = Path('/run/ddc-experience/ops-report.json')
ROUTE = '/api/ops/wallet-login-report'


GUARD = Path('/run/ddc-login-guard/current.json')
CHAIN = Path('/run/ddc-chain-observer/current.json')


def chain_summary():
    # The network probe has no access to Docker or login records. Only share
    # fixed status fields: no RPC payloads, provider endpoints or error text.
    try:
        if not 0 <= time.time() - CHAIN.stat().st_mtime < 900:
            return {'warnings':['stale']}
        if CHAIN.stat().st_size > 8192:
            raise ValueError('oversize chain report')
        record = json.loads(CHAIN.read_bytes())
        if not 0 <= time.time() - record['at'] < 900:
            return {'warnings':['stale']}
        names = {'explorer', 'testnet', 'alpha'}
        warnings = record['warnings']
        if (not isinstance(warnings, list) or
                any(not re.fullmatch(r'[a-z_]{1,48}', w) for w in warnings)
                or record['wallet'] not in names
                or record['bridge'] not in ('unavailable', 'unverified', 'maintenance')
                or record['checkpoint'] is not None and type(record['checkpoint']) is not int
                or any(name not in names or type(value) is not bool
                       for name,value in record['walletMatches'].items())):
            raise ValueError('unexpected chain record')
        nodes = {}
        for name, node in record['nodes'].items():
            fields = ('height', 'timestamp', 'chainId')
            if name not in names or not all(type(node[k]) is int for k in fields):
                raise ValueError('unexpected node')
            nodes[name] = {k:node[k] for k in fields}
        return dict(at=record['at'], wallet=record['wallet'], nodes=nodes,
                    checkpoint=record['checkpoint'], walletMatches=record['walletMatches'],
                    bridge=record['bridge'], warnings=warnings)
    except FileNotFoundError:
        return None  # Optional on deployments without the chain timer.
    except (OSError, KeyError, TypeError, ValueError, AttributeError, RecursionError):
        return {'warnings':['unavailable']}


def login_summary():
    try:
        if not 0 <= time.time() - GUARD.stat().st_mtime < 1500:
            return None
        snapshot = json.loads(GUARD.read_text())
        login = snapshot['login'] or {}
        warnings = list(snapshot['warnings'])
        for a in login.get('alerts',[]):
            prefix = '/'.join([a['platform'],a['channel'],a['release'][:8],str(a['hours'])+'h',a['metric']])
            if prefix in warnings:
                def display(value):
                    return f'{value*100:.1f}%' if a['metric'].endswith('Rate') else f'{value/1000:.2f}s'
                warnings[warnings.index(prefix)] = (f"{prefix} · {display(a['previous'])} (n={a['previousN']})"
                    f" → {display(a['current'])} (n={a['currentN']})")
        result = dict(at=snapshot['at'], warnings=warnings,
                      comparable=bool(login.get('comparisons')))
        if 'lcp24h' in snapshot:
            result['lcp24h'] = snapshot['lcp24h']
        if login.get('currentChecks'):
            result['currentChecks'] = login['currentChecks']
        return result
    except (ValueError, TypeError, AttributeError, OSError, KeyError):
        return None


def guard_summary():
    login = login_summary()
    chain = chain_summary()
    if not chain:
        return login
    if login is None:
        login = dict(at=time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(chain.get('at', 0))),
                     warnings=['login_guard_unavailable'], comparable=False)
    login['chain'] = chain
    login['warnings'].extend('chain/' + w for w in chain['warnings'])
    return login


def check(header):
    if not re.fullmatch(r'Bearer [\w-]+\.[\w-]+\.[\w-]+', header, re.ASCII) or len(header) > 4096:
        return 401
    # HEAD on the existing protected ops route. Never accept a redirect or fallback HTML.
    api = http.client.HTTPConnection('127.0.0.1', 10020, timeout=4)
    try:
        api.request('HEAD', '/api/ops/operations?limit=1', headers={'Authorization': header})
        reply = api.getresponse()
        if reply.status in (401,403):
            return reply.status
        if reply.status != 200 or reply.getheader('Content-Type','').split(';')[0] != 'application/json':
            return 503
    except (OSError, http.client.HTTPException):
        return 503
    finally:
        api.close()
    # The ordinary ops GET policy also accepts demo. Only an explicit signed admin role qualifies.
    try:
        payload = header.split('.')[1]
        claims = json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))
        if (claims.get('type') == 'ops_admin' and claims.get('role') == 'admin'
                and claims.get('sub') and claims.get('exp',0) > time.time()):
            return 200
    except (ValueError, TypeError, AttributeError, RecursionError):
        pass
    return 403


class Handler(BaseHTTPRequestHandler):
    timeout = 6

    def log_message(self, *args):
        pass

    def do_GET(self):
        status = check(self.headers.get('Authorization','')) if self.path == ROUTE else 404
        data = b'{}'
        if status == 200:
            try:
                if not 0 <= time.time() - REPORT.stat().st_mtime < 1500:
                    raise ValueError('snapshot stale')
                data = json.dumps({**json.loads(REPORT.read_bytes()), 'guard':guard_summary()},
                                  separators=(',',':')).encode()
            except (OSError, ValueError):
                status = 503
        self.send_response(status)
        self.send_header('Content-Type','application/json')
        self.send_header('Cache-Control','private, no-store')
        self.send_header('Content-Length',str(len(data)))
        self.end_headers()
        self.wfile.write(data)


if __name__ == '__main__':
    with socketserver.UnixStreamServer('', Handler, bind_and_activate=False) as server:
        server.socket.close()
        server.socket = socket.socket(fileno=3)
        server.serve_forever()
