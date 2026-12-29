"""Read-only login probes. Only aggregate results leave this process."""
import json, os, re, subprocess, sys, time, statistics
from pathlib import Path
from collections import Counter, defaultdict
ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
import login_report as report
import login_alerts
from vitals import Pages
import summarize as m

STATE = Path('/run/ddc-login-guard')
HOUR = report.HOUR


def api_summary(lines, start):
    # Web3Auth 201 means registration, 200 is an existing account.
    times = {'new': [], 'returning': []}
    errors = 0
    for line in lines:
        if not re.search(rb'/api/auth/web3auth-login(?=[ ?"])', line):
            continue
        matched = re.search(rb' (200|201|5\d\d) ([0-9.]+) ms ', re.sub(rb'\x1b\[[0-9;]*m', b'', line))
        if not matched:
            continue
        if matched[1].startswith(b'5'):
            errors += 1
        else:
            times['new' if matched[1] == b'201' else 'returning'].append(float(matched[2]))
    return dict(since=m.date(start), errors=errors, **{
        k: dict(n=len(v), p50Ms=round(statistics.median(v)) if v else None) for k,v in times.items()})


def api_warnings(api):
    out = []
    if api['errors'] >= 3:
        out.append('login_http_5xx')
    for k,limit in [('new', 750), ('returning', 500)]:
        if api[k]['n'] >= 10 and api[k]['p50Ms'] > limit:
            out.append(k + '_account_slow')
    return out


# Review thresholds for mature current windows. Unlike regression comparisons,
# these also work for new builds and chronically slow channels.
LIMIT_MS = {'p50Ms': 8000, 'p90Ms': 20000, 'authReplyP50Ms': 8000,
            'authReplyP90Ms': 15000, 'otpSendP50Ms': 5000, 'otpSendP90Ms': 10000}


NATIVE_STEPS = ('actionOnly', 'providerOnly', 'sdkSeen', 'connectSeen',
                'tabSeen', 'returned', 'account', 'otp')


def current_checks(rows, end, hours):
    by_platform = defaultdict(Counter)
    findings = {}

    def rate(prefix, label, hits, total):
        if total >= 30 and hits * 5 >= total:
            findings[prefix + label] = dict(hits=hits, total=total)

    for row in rows:
        # One whole bucket per cohort from report.reduce. Never join quantiles.
        if m.parse_date(row['end']) != end:
            continue
        if m.parse_date(row['start']) != end - hours * HOUR:
            raise ValueError('Expected a complete guard bucket')
        platform, channel, release = row['platform'], row['channel'], row['release']
        if platform not in m.PLATFORMS:
            continue
        counts = row['counts']
        n = row['attempts'] - counts.get('invalid', 0)
        missing = counts.get('noTerminal', 0)
        failed = counts.get('failed', 0)
        stats = by_platform[platform]
        stats.update(attempts=n, missing=missing, failed=failed)
        if platform in ('android', 'ios'):
            # Missing terminal != failure. Include unclassified builds, and avoid
            # blaming the SDK when the client sent no native checkpoint at all.
            steps = row.get('nativeEvidence', {})
            for label in NATIVE_STEPS:
                stats[label] += steps.get('noTerminal/' + label, 0)
        known_release = m.RELEASE.fullmatch(release)
        if not known_release:
            stats.update(unclassifiedRelease=n)
        if channel not in m.CHANNELS - {'unknown', 'other'}:
            stats.update(unclassified=n, unclassifiedFailures=failed)
            continue
        if not known_release:
            continue
        prefix = f'{platform}/{channel}/{release[:8]}/{hours}h/'
        rate(prefix, 'missingTerminal', missing, n)
        rate(prefix, 'absoluteErrors', failed + counts.get('timedOut', 0), n)
        for key, samples, ms in login_alerts.timings(row):
            if key not in LIMIT_MS:
                continue
            minimum = 50 if key.lower().endswith('p90ms') else 20
            if samples >= minimum and ms >= LIMIT_MS[key]:
                findings[prefix + 'slow_' + key] = dict(samples=samples, ms=ms)

    for platform, counts in by_platform.items():
        prefix = f'{platform}/all/{hours}h/'
        for key in ('unclassified', 'unclassifiedRelease', 'missing'):
            rate(prefix, key, counts[key], counts['attempts'])
        rate(prefix, 'explicitFailures', counts['failed'], counts['attempts'])
        if platform in ('android', 'ios'):
            for label in NATIVE_STEPS:
                rate(prefix, 'noTerminal/' + label, counts[label], counts['attempts'])
        rate(prefix, 'unclassifiedFailures', counts['unclassifiedFailures'], counts['failed'])
    return findings


def stale_actions(state, now):
    # Collector receipt clock only. A quiet period cannot prove an outage.
    return not any('login_action' in events and 'open_tap' not in events
                   and not events['login_action'][2]
                   and now - 2 * HOUR <= events['login_action'][1] <= now
                   for events in state.flows.values())


def collect(worker, now):
    if not re.fullmatch('ddcnew-wa-[0-9a-f]{7,40}-forward', worker):
        raise ValueError('unexpected worker')
    result = {}
    try:
        p = subprocess.run(['docker','exec','-i',worker,'node'],input=(ROOT/'db_perf.cjs').read_bytes(),
                           stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=25)
        db = json.loads(p.stdout)
        if p.returncode not in (0,1,2) or db['status'] != ['ok','warn','critical'][p.returncode]:
            raise ValueError('DB probe failed')
        result['database'] = db
    except Exception:
        result['database'] = {'status':'error'}
    try:
        start = now - 6*HOUR
        with subprocess.Popen(['docker','logs','--since',str(start//1000),'--until',str(now//1000),worker],
                              stdout=subprocess.PIPE,stderr=subprocess.DEVNULL) as child:
            api = api_summary(child.stdout,start)
        if child.returncode:
            raise RuntimeError('worker logs missing')
        result['api'] = api
    except Exception:
        result['api'] = None
    try:
        end = now - 1800000
        start = end - 48*HOUR
        from release_registry import registry
        versions, _ = registry(ROOT.parent)
        pages = Pages()
        state, reasons = report.read(report.logs(start-m.WAIT,now),start,now,versions,pages)
        result['lcp24h'] = pages.summary(now-24*HOUR, now)
        result['lcp24h']['partial'] = state.first_log > now-24*HOUR
        result['login'] = {'comparisons':{}, 'alerts':[], 'windows':{},
                           'staleActions':stale_actions(state, now), 'currentChecks':{}}
        for hours in (6,24):
            data = report.reduce(state,reasons,end-hours*2*HOUR,end,now,hours*HOUR,(None,None,None))
            if data['partial'] and hours == 24:
                result['login']['windows'][hours] = {'partial':True}
                continue
            evaluated = login_alerts.evaluate(data,hours)
            result['login']['currentChecks'].update(current_checks(data['rows'],end,hours))
            result['login']['windows'][hours] = evaluated
            if evaluated['comparisons']:
                result['login']['comparisons'][hours] = evaluated['comparisons']
            result['login']['alerts'].extend(dict(a, hours=hours) for a in evaluated['alerts'])
    except Exception:
        result['login'] = None
    return dict(at=m.date(now), **result)


def signals(snapshot):
    db,api,login = (snapshot[k] for k in ('database','api','login'))
    warnings = db.get('warnings',[]) + db.get('critical',[])
    if db['status']=='error':
        warnings.append('database_unavailable')
    warnings.extend(api_warnings(api) if api else ['api_unavailable'])
    pages = snapshot.get('lcp24h', {})
    if pages.get('overflow'):
        warnings.append('lcp_overflow')
    elif not pages.get('partial'):
        for platform, values in pages.get('platforms', {}).items():
            if (values.get('p75Ms') or 0) > 2500:
                warnings.append(platform + '/24h/slow_lcp_p75')
    if login is None:
        warnings.append('login_unavailable')
    else:
        if login.get('staleActions'):
            warnings.append('login_actions_stale_or_quiet')
        warnings.extend(login.get('currentChecks', {}))
        for a in login['alerts']:
            warnings.append('/'.join((a['platform'],a['channel'],a['release'][:8],str(a['hours'])+'h',a['metric'])))
    return sorted(set(warnings))


def main():
    now = int(time.time()//900)*900000
    snap = collect(sys.argv[1], now)
    snap['warnings'] = signals(snap)
    target = STATE/'current.json'
    prev = json.loads(target.read_text()) if target.exists() else {}
    tmp = STATE/'next.json'
    tmp.write_text(json.dumps(snap))
    tmp.chmod(0o640)
    tmp.replace(target)
    if snap['warnings'] != prev.get('warnings'):
        print('<4>Login guard', json.dumps(snap['warnings'])) if snap['warnings'] else print('<5>Login guard recovered')
    if any(w.endswith('_unavailable') for w in snap['warnings']):
        sys.exit('Login guard incomplete')


if __name__=='__main__':
    main()
