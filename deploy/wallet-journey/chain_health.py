"""Fixed, public, read-only endpoints. Never run inside the Docker log reader."""
import argparse
import concurrent.futures
import json
import os
from pathlib import Path
import re
import time
import urllib.request

STATE = Path('/run/ddc-chain-observer/current.json')
NODES = {'explorer': 'explorer', 'alpha': 'dev-exp-alpha', 'testnet': 'testnet'}
CHAIN_ID = 44508
DEPTH = 64


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def fetch(url, body=None):
    request = urllib.request.Request(url, data=body, headers={'Content-Type': 'application/json', 'User-Agent': 'DataDanceObserver/1.0'})
    with urllib.request.build_opener(NoRedirect()).open(request, timeout=4) as reply:
        data = reply.read(524289)
        if len(data) > 524288 or reply.status != 200:
            raise ValueError('invalid response')
        return data


def rpc(node, method, params):
    url = 'https://' + NODES[node] + '.datadance.ai/eth/rpc'
    body = json.dumps(dict(jsonrpc='2.0', id=1, method=method, params=params)).encode()
    reply = json.loads(fetch(url, body))
    if reply.get('id') != 1 or reply.get('jsonrpc') != '2.0' or 'error' in reply:
        raise ValueError('invalid RPC')
    return reply['result']


def number(value):
    if not re.fullmatch('0x[0-9a-fA-F]{1,16}', value):
        raise ValueError('invalid quantity')
    return int(value, 16)


def block(node, height):
    result = rpc(node, 'eth_getBlockByNumber', [height, False])
    if not re.fullmatch('0x[a-fA-F0-9]{64}', result['hash']):
        raise ValueError('invalid hash')
    return number(result['number']), number(result['timestamp']), result['hash'].lower()


def head(node):
    chain = number(rpc(node, 'eth_chainId', []))
    height, stamp, _ = block(node, 'latest')
    return dict(chainId=chain, height=height, timestamp=stamp)


def bridge():
    # A landing page cannot prove that a deposit or withdrawal settles.
    page = fetch('https://bridge.datadance.ai/').lower()
    if b'bridge is under maintenance' in page or b'bridge maintenance' in page:
        return 'maintenance'
    return 'unverified'


def probe(wallet, now, previous=None):
    if wallet not in NODES:
        raise ValueError('unknown Wallet network')
    warnings, nodes = [], {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        landing = pool.submit(bridge)
        jobs = {name:pool.submit(head, name) for name in NODES}
        for name, job in jobs.items():
            try:
                item = job.result()
            except Exception:
                warnings.append(name + '_unavailable')
                continue
            nodes[name] = item
            if item['chainId'] != CHAIN_ID:
                warnings.append(name + '_chain_id')
            if not -30 <= now - item['timestamp'] <= 120:
                warnings.append(name + '_stale')
            if previous and 60 <= now - previous['at'] <= 1800:
                old = previous['nodes'].get(name)
                if old and item['height'] <= old['height']:
                    warnings.append(name + '_not_advancing')
        try:
            status = landing.result()
        except Exception:
            status = 'unavailable'
        if status != 'unverified':
            warnings.append('bridge_' + status)

        # A lagging test endpoint must not drag the production comparison back to genesis.
        pair = {wallet, 'explorer'}
        checkpoint = None
        matches = {}
        if pair <= nodes.keys():
            checkpoint = min(nodes[n]['height'] for n in pair) - DEPTH
            if checkpoint <= 0:
                checkpoint = None
                warnings.append('checkpoint_unavailable')
            else:
                hashes = {}
                jobs = {n: pool.submit(block, n, hex(checkpoint)) for n in nodes}
                for name, job in jobs.items():
                    try:
                        height, _, digest = job.result()
                        if height != checkpoint:
                            raise ValueError('wrong block')
                        hashes[name] = digest
                    except Exception:
                        warnings.append(name + '_checkpoint_unavailable')
                for name in ('explorer', 'testnet'):
                    if wallet in hashes and name in hashes:
                        matches[name] = hashes[name] == hashes[wallet]
        if matches.get('explorer') is False:
            warnings.append('wallet_explorer_diverged')
        if matches.get('testnet'):
            warnings.append('wallet_matches_testnet')
    return dict(at=now, wallet=wallet, nodes=nodes, checkpoint=checkpoint,
                walletMatches=matches, bridge=status, warnings=sorted(warnings))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--wallet', choices=NODES, required=True)
    parser.add_argument('--write', action='store_true')
    opts = parser.parse_args()
    previous = None
    if opts.write and STATE.exists():
        previous = json.loads(STATE.read_bytes())
    result = probe(opts.wallet, int(time.time()), previous)
    if opts.write:
        tmp = STATE.with_suffix('.tmp')
        tmp.write_text(json.dumps(result))
        tmp.chmod(0o640)
        os.replace(tmp, STATE)
    print(json.dumps(result))


if __name__ == '__main__':
    main()
