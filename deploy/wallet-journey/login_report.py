"""Private login report. Read timestamped collector logs on the host, emit aggregates only."""
import argparse
from collections import Counter, defaultdict
import json
import math
import os
import re
import statistics
import subprocess
import sys

import summarize as m

HOUR = 3600000
BASE = 'ddc-journey-collector-v86'
REASONS = {'cancelled', 'timeout', 'connection', 'incomplete', 'provider', 'identity', 'account',
           'unexpected', 'invalidEmail', 'invalidCode', 'unavailable', 'rateLimit', 'offline'}
PHASES = {'provider', 'identity', 'account', 'return', 'otp_send', 'otp_verify'}


# Native bridge checkpoints may be stamped in the same millisecond.
ORDER = {name: i for i, name in enumerate((
    'login_action', 'provider_start', 'otp_send_start', 'otp_send_done', 'otp_verify_start',
    'otp_verify_done', 'native_sdk_start', 'native_connect_start', 'native_tab_created',
    'login_backgrounded', 'native_callback_received', 'native_foreground', 'native_connect_return',
    'native_identity_ready', 'provider_return', 'login_account_request_start',
    'login_account_response', 'native_profile_start', 'native_profile_done', 'native_session_start', 'account_ready'))}


def logs(start, end):
    names = subprocess.check_output(['docker', 'ps', '-a', '--filter', 'name=' + BASE,
                                     '--format', '{{.Names}}'], text=True).splitlines()
    if BASE not in names:
        raise RuntimeError('collector missing')
    for name in reversed(names):
        if not re.fullmatch(BASE + r'(-pre[0-9a-f]{3,40})?', name):
            continue
        cmd = ['docker', 'logs', '--timestamps', '--since', str(start // 1000),
               '--until', str(end // 1000 + 1), name]
        with subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
            yield from proc.stdout
        if proc.returncode:
            raise RuntimeError('collector read failed')


def read(lines, start, asof, versions, pages=None):
    state = m.Journeys(versions)
    reasons = defaultdict(set)
    window = m.WINDOW
    try:
        m.WINDOW = asof - start + m.WAIT
        for line in lines:
            if len(line) > m.MAX_LINE:
                if b'wallet_journey_timing' in line or b'wallet_provider_return_timing' in line:
                    raise RuntimeError('oversized timing record')
                continue
            try:
                received = m.parse_date(line.split(b' ', 1)[0].decode('ascii'))
            except (ValueError, OverflowError, OSError):
                continue
            if not start - m.WAIT <= received <= asof:
                continue
            if pages is not None and b'wallet_page_vital' in line:
                try:
                    row = json.loads(line.partition(b' ')[2])
                    if isinstance(row, dict) and row.get('event') == 'wallet_page_vital':
                        pages.record(row.get('pageVital'), received)
                        continue
                except (ValueError, RecursionError):
                    continue
            state.evidence(line, asof)
            if b'loginFailures' not in line:
                continue
            row = json.loads(line.partition(b' ')[2])
            if row.get('event', row.get('message')) != 'wallet_journey_timing':
                continue
            for item in row.get('loginFailures', []):
                key = item['flow'], item['stage'], item['at']
                event = state.flows.get(key[0], {}).get(key[1])
                if (event and event[0][0] == key[2] and item.get('phase') in PHASES
                        and item.get('reason') in REASONS):
                    reasons[key].add(item['phase'] + '/' + item['reason'])
    finally:
        m.WINDOW = window
    if state.dropped or state.first_log is None:
        raise RuntimeError('collector empty or over capacity')
    return state, reasons


def dimension(events, index):
    values = {x[index] for x, _, duplicate in events.values() if not duplicate} - {'unknown'}
    return 'mixed' if len(values) > 1 else next(iter(values), 'unknown')


# Intervals are not additive. A hidden interval can overlap any phase.
PAIRS = (
    ('otpToAccount', 'otp_verify_done', 'account_ready'),
    ('authConnect', 'provider_return_auth_connecting', 'provider_return_auth_connected'),
    ('connectorFinish', 'provider_return_auth_connected', 'provider_return_connector_ready'),
    ('authFrame', 'provider_return_frame_start', 'provider_return_frame_ready'),
    ('authReply', 'provider_return_dispatch_sent', 'provider_return_callback_received'),
    ('sessionFetch', 'provider_return_session_fetch_start', 'provider_return_session_fetch_end'),
    ('hidden', 'provider_return_page_hidden', 'provider_return_page_visible'),
    ('nativeSetup', 'native_sdk_start', 'native_connect_start'),
    ('tabCreation', 'native_connect_start', 'native_tab_created'),
    ('callbackToSdk', 'native_callback_received', 'native_connect_return'),
    ('identity', 'native_connect_return', 'native_identity_ready'),
    ('account', 'login_account_request_start', 'login_account_response'),
    ('profile', 'login_account_response', 'account_ready'),
    ('profileFetch', 'native_profile_start', 'native_profile_done'),
    ('sessionCommit', 'native_session_start', 'account_ready'),
    ('homeRender', 'account_ready', 'wallet_ready'),
)


def native_evidence(events, at, stop, status):
    seen = {key: item[0] for key, (item, _, dup) in events.items() if not dup and at <= item[0] <= stop}
    out = Counter()
    first = m.NATIVE_FIRST.intersection(seen)
    retry = seen.get('native_retry_started')
    conflict = any(events[k][2] for k in m.NATIVE_RETRY.intersection(events))
    if conflict or len(first) > 1 or (retry is not None and any(seen[k] > retry for k in first)):
        out['ambiguousFirst'] += 1
    else:
        reason = next(iter(first))[len('native_first_') :] if first else 'unknown'
        if first:
            out['first/' + reason] += 1
        if retry is not None:
            out['retry/' + reason + '/' + status] += 1
    if 'provider_start' in seen:
        out['providerStarted'] += 1
        if 'native_connect_start' in seen:
            out['connectObserved'] += 1
        if 'native_tab_created' in seen:
            out['tabObserved'] += 1
    if status not in ('failed', 'noTerminal', 'incomplete', 'cancelled', 'timedOut'):
        return out
    # Order by evidence, not last timestamp. A foreground transition alone is not a callback.
    for label, keys in (
        (
            'account',
            (
                'login_account_request_start',
                'login_account_response',
                'native_profile_start',
                'native_profile_done',
                'native_session_start',
                'account_ready',
            ),
        ),
        (
            'returned',
            (
                'provider_return',
                'native_identity_ready',
                'native_connect_return',
                'native_callback_received',
            ),
        ),
        ('otp', ('otp_send_start', 'otp_send_done', 'otp_verify_start', 'otp_verify_done')),
        ('tabSeen', ('native_tab_created',)),
        ('connectSeen', ('native_connect_start',)),
        ('sdkSeen', ('native_sdk_start',)),
        ('providerOnly', ('provider_start',)),
    ):
        if any(k in seen for k in keys):
            break
    else:
        label = 'actionOnly'
    key = status + '/' + label
    out[key] += 1
    for k in ('login_backgrounded', 'native_foreground', 'native_restart_seen'):
        if k in seen:
            out[key + '/' + k] += 1
    if status == 'failed':
        ms = stop - at
        # Wall time includes input and background time. Never infer cause from the duration.
        band = 'lt2s' if ms < 2000 else '2to15s' if ms < 15000 else '15to60s' if ms < 60000 else 'ge60s'
        out[key + '/' + band] += 1
    return out


def collect_session(events, start, end, bucket, filters, counts, spans):
    # Cold verification and each retry have independent flows. Interactive
    # logins can append session_home and restore events after wallet_ready.
    starts = m.SESSION_STARTS.intersection(events)
    if len(starts) > 1 or any(v[2] for v in events.values()):
        return
    entry = next(iter(starts), 'session_home')
    if entry not in events or any(len(group.intersection(events)) > 1
                                  for group in (m.SESSION_RESULTS, m.RESTORE_RESULTS)):
        return
    (at, platform, channel, _, release), receipt, _ = events[entry]
    if not start <= receipt < end or any(selected and value not in selected
            for selected, value in zip(filters, (platform, channel, release))):
        return
    if any((p, c, r) != (platform, channel, release) or not at <= t <= at + m.WAIT
           for (t, p, c, _, r), _, _ in events.values()):
        return
    key = (start + (receipt - start) // bucket * bucket, platform, channel, release, entry)
    counts[key].update(events.keys())

    def sample(left, right):
        if left in events and right in events:
            duration = events[right][0][0] - events[left][0][0]
            if duration >= 0:
                spans[key][left + '→' + right].append(duration)

    if starts:
        for stage in ('session_preview', 'session_home', *sorted(m.SESSION_RESULTS)):
            sample(entry, stage)
        sample('session_verified', 'session_home')
    sample('session_home', 'restore_start')
    for stage in sorted(m.RESTORE_RESULTS):
        sample('restore_start', stage)


def callback_evidence(events, at, status, stop, counts):
    # Connector timeout is a recoverable signal. Only a login terminal
    # determines the outcome. Never infer a timeout from a missing callback.
    sent = 'provider_return_dispatch_sent'
    reply = 'provider_return_callback_received'
    timer = 'provider_return_connector_timeout'
    if not {sent, reply, timer}.intersection(events):
        return False
    relevant = {sent, reply, timer, 'provider_return_navigation'}.intersection(events)
    if status == 'invalid' or any(events[k][2] or not at <= events[k][0][0] <= at + m.WAIT
                                  for k in relevant):
        counts['ambiguous'] += 1
        return False
    if timer in events and events[timer][0][0] <= stop:
        counts['timeout'] += 1
        if status in ('success', 'redirectSuccess'):
            counts['lateSuccess'] += 1
        elif status == 'failed':
            counts['lateFailure'] += 1
    elif status == 'timedOut':
        counts['timeout'] += 1
    if sent not in events or events[sent][0][0] > stop:
        counts['missingDispatch'] += 1
        return False
    counts['dispatch'] += 1
    # A correlated device observation, not a root-cause diagnosis.
    until = min(stop, events[reply][0][0]) if reply in events else stop
    for marker, label in (('provider_return_wait_offline', 'offlineSeen'),
                          ('provider_return_wait_stalled', 'longTaskSeen')):
        if marker in events and not events[marker][2] and events[sent][0][0] <= events[marker][0][0] <= until:
            counts[label] += 1
    if reply not in events:
        counts['pending' if status == 'pending' else 'noCallback'] += 1
        return False
    if events[reply][0][0] < events[sent][0][0]:
        counts['ambiguous'] += 1
        return False
    counts['received'] += 1
    if events[reply][0][0] > stop:
        counts['afterTerminal'] += 1
    return True


def reduce(state, reasons, start, end, asof, bucket, filters, public=None, split_installs=False):
    groups = defaultdict(Counter)
    details = defaultdict(Counter)
    waits = defaultdict(list)
    phases = defaultdict(lambda: defaultdict(list))
    native = defaultdict(Counter)
    breakdown = defaultdict(Counter)
    offsets = defaultdict(lambda: defaultdict(list))
    traces = defaultdict(list)
    callbacks = defaultdict(Counter)
    deliveries = defaultdict(Counter)
    session_counts = defaultdict(Counter)
    session_spans = defaultdict(lambda: defaultdict(list))
    for flow, events in state.flows.items():
        for stage, (reported, signal) in state.delivery.get(flow, {}).items():
            (_, p, c, _, r), _, uncertain = events[stage]
            if not uncertain and start <= reported < end and not any(
                    selected and value not in selected for selected, value in zip(filters, (p, c, r))):
                deliveries[start + (reported - start) // bucket * bucket, p, c, r][signal] += 1
        if m.RESUME.intersection(events):
            session = {k: v for k, v in events.items() if k in m.RESUME}
            events = {k: v for k, v in events.items() if k not in m.RESUME}
            if 'open_tap' not in events:
                collect_session(session, start, end, bucket, filters, session_counts, session_spans)
        if 'login_action' not in events or 'open_tap' in events:
            continue
        (at, platform, *_), receipt, ambiguous = events['login_action']
        if not start <= receipt < end:
            continue
        channel, release = dimension(events, 2), dimension(events, 4)
        if any(selected and value not in selected for selected, value in
               zip(filters, (platform, channel, release))):
            continue
        install = state.installs.get(flow, {}) if split_installs else {}
        key = (start + (receipt - start) // bucket * bucket, platform, channel, release,
               *(install.get(k, 'unknown') for k in m.INSTALL_FIELDS))
        finals = [k for k in m.TERMINALS['login'] if k in events]
        term = finals[0] if finals else None
        status = m.TERMINALS['login'].get(term)
        if (ambiguous or 'mixed' in (channel, release) or len(finals) > 1
                or any(x[0][1] != platform for x in events.values())
                or term and (events[term][2] or not at <= events[term][0][0] <= at + m.WAIT)):
            status = 'invalid'
        elif not term:
            status = 'noTerminal' if asof - receipt >= m.WAIT else 'pending'
        groups[key][status] += 1
        measurements = {}
        stop = events[term][0][0] if term else at + m.WAIT
        paired = platform == 'web' and callback_evidence(events, at, status, stop, callbacks[key])
        if paired and status in ('failed', 'timedOut'):
            ms = events['provider_return_callback_received'][0][0] - events['provider_return_dispatch_sent'][0][0]
            phases[key]['authReplyFailed' if status == 'failed' else 'authReplyTimedOut'].append(ms)
            # Publish only elapsed time through a callback that preceded the terminal.
            # Never publish failure details, IDs or any pending/censored wait.
            if events['provider_return_callback_received'][0][0] <= stop:
                measurements['authReplyUnsuccessful'] = ms
        retried = flow in state.retried
        def sample(label, left, right):
            a, b = events.get(left), events.get(right)
            if a and b and not a[2] and not b[2] and at <= a[0][0] <= b[0][0] <= stop:
                measurements[label] = b[0][0] - a[0][0]
        if status != 'invalid':
            sample('otpSend', 'otp_send_start', 'otp_send_done')
            sample('otpVerify', 'otp_verify_start', 'otp_verify_done')
        if status in ('success', 'redirectSuccess'):
            for label, left, right in PAIRS:
                if label == 'authReply' and not paired:
                    continue
                if retried and (left.startswith('native_') or right.startswith('native_')):
                    continue
                if label == 'homeRender' and platform not in ('ios', 'android'):
                    continue
                a, b = events.get(left), events.get(right)
                if a and b and not a[2] and not b[2] and at <= a[0][0] <= b[0][0] <= events[term][0][0]:
                    measurements[label] = b[0][0] - a[0][0]
        if status == 'success':
            sample('login', 'login_action', term)
            sample('providerToReady', 'provider_return', term)
            wait = None if retried else m.observed_wait(events, channel, term)
            if wait is not None:
                waits[key].append(wait)
                measurements['observed'] = wait
        for label in ['otpSend', 'otpVerify', *(name for name, _, _ in PAIRS)]:
            if label in measurements:
                phases[key][label].append(measurements[label])
        flags = []
        code = 'unknown'
        if status in ('failed', 'timedOut', 'cancelled', 'incomplete', 'noTerminal'):
            codes = reasons.get((flow, term, events[term][0][0]), set()) if term else set()
            code = next(iter(codes)) if len(codes) == 1 else 'unknown'
            valid = [s for s, (x, _, dup) in events.items() if not dup and s not in m.NATIVE_RETRY and at <= x[0] <= stop
                     and s not in ('login_start', 'login_backgrounded', term)]
            last = max(valid, key=lambda s: (events[s][0][0], ORDER.get(s, 2), s))
            bg = 'backgroundSeen' if 'login_backgrounded' in events else 'notObserved'
            details[key][status, code, last, bg] += 1
            if status == 'timedOut' and channel == 'email_otp':
                # Older clients have no phase. Do not infer one from elapsed time.
                phase = {'otp_send/timeout': 'sendTimeout', 'otp_verify/timeout': 'verifyTimeout'}.get(code)
                flags.append(phase or 'otherOtpTimeout')
            if status == 'noTerminal' and platform in ('ios', 'android'):
                if last in ('login_account_request_start', 'login_account_response',
                            'native_profile_start', 'native_profile_done', 'native_session_start', 'account_ready') or any(
                        name in valid for name in ('native_callback_received', 'native_connect_return',
                        'native_identity_ready', 'provider_return')):
                    flags.append('nativeAfterReturn')
                elif 'native_connect_start' in valid or 'native_tab_created' in valid:
                    flags.append('nativeAwaitReturn')
                else:
                    flags.append('nativeOtherMissing')
        if channel == 'unknown' and status == 'failed':
            flags.append('unknownChannelFailure')
        # Private only. Count flows, never people. Offsets include interaction and
        # are never summed into observed waiting. Retain no flow IDs or absolute times.
        if status != 'invalid':
            steps = [(name, value[0] - at) for name, (value, _, dup) in events.items()
                     if not dup and at <= value[0] <= stop and name != 'login_start']
            steps.sort(key=lambda x: (x[1], x[0] == term, ORDER.get(x[0], 2), x[0]))
            for name, offset in steps:
                offsets[key][name].append(offset)
            samples = traces[key]
            samples.append((receipt, dict(status=status, reason=code, steps=steps)))
            samples.sort(key=lambda pair: pair[0], reverse=True)
            del samples[3:]
        if platform in ('ios', 'android') and status != 'invalid':
            if retried and 'native_connect_start' in events:
                native[key]['retryTimingExcluded'] += 1
            native[key].update(native_evidence(events, at, stop, status))
        breakdown[key].update(flags)
        if public is not None:
            public.add(receipt, platform, channel, status, measurements, flags)
            if isinstance(public, PublicDay):
                public.add_version(receipt, platform, channel, status, measurements, flags, release, install)
    # Keep only the newest 100 traces across all hourly cohorts.
    newest = sorted(((t, key, trace) for key, samples in traces.items() for t, trace in samples),
                    key=lambda item: item[0], reverse=True)
    examples = defaultdict(list)
    for _, key, trace in newest[:100]:
        examples[key].append(trace)
    rows = []
    for key, counts in sorted(groups.items()):
        time, platform, channel, release, version, build, source = key
        values = sorted(waits[key])
        rows.append(dict(start=m.date(time), end=m.date(min(time + bucket, end)), platform=platform,
                         channel=channel, release=release, appVersion=version, appBuild=build,
                         installSource=source, callbackEvidence=callbacks[key], nativeEvidence=native[key], breakdown=breakdown[key], attempts=sum(counts.values()), counts=counts,
                         samples=len(values), p50Ms=statistics.median(values) if values else None,
                         p90Ms=values[math.ceil(.9 * len(values)) - 1] if len(values) >= 20 else None,
                         stageStats={name: [len(items), statistics.median(items)]
                                     for name, items in offsets[key].items()},
                         traces=examples[key],
                         phaseP90={label: [len(items), sorted(items)[math.ceil(.9 * len(items)) - 1]]
                                   for label, items in phases[key].items() if len(items) >= 50},
                         phaseMedians={label: [len(items), statistics.median(items)]
                                       for label, items in phases[key].items()},
                         details=[[*k, n] for k, n in sorted(details[key].items())]))
    session_rows = [
        dict(start=m.date(t), end=m.date(min(t + bucket, end)), platform=p, channel=c, release=r,
             entry=entry, counts=counts,
             phaseMedians={label: [len(items), statistics.median(items)]
                           for label, items in session_spans[t,p,c,r,entry].items()})
        for (t,p,c,r,entry), counts in sorted(session_counts.items())]
    delivery_rows = [
        dict(start=m.date(t), end=m.date(min(t + bucket, end)), platform=p, channel=c, release=r,
             counts=counts)
        for (t,p,c,r), counts in sorted(deliveries.items())]
    return dict(start=m.date(start), end=m.date(end), asOf=m.date(asof), sessionRows=session_rows,
                deliveryRows=delivery_rows,
                firstLog=m.date(state.first_log), partial=state.first_log > start,
                invalidEvents=state.invalid_rows, rows=rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--start', required=True, type=m.parse_date)
    parser.add_argument('--end', required=True, type=m.parse_date)
    parser.add_argument('--as-of', type=m.parse_date, default=m.clock())
    parser.add_argument('--hours', type=int, default=24)
    parser.add_argument('--platform', action='append', choices=m.PLATFORMS)
    parser.add_argument('--channel', action='append', choices=m.CHANNELS)
    parser.add_argument('--release', action='append')
    parser.add_argument('--docker', action='store_true')
    args = parser.parse_args()
    versions = set(os.environ.get('DDC_JOURNEY_RELEASES', '').split())
    if (not args.start < args.end <= args.as_of <= m.clock() or args.hours < 1
            or len(versions) > 500 or any(not m.RELEASE.fullmatch(v) for v in versions)
            or set(args.release or []) - versions - {'unknown', 'unrecognized', 'mixed'}):
        parser.error('invalid time window or unregistered release')
    lines = logs(args.start - m.WAIT, args.as_of) if args.docker else sys.stdin.buffer
    state, reasons = read(lines, args.start, args.as_of, versions)
    print(json.dumps(reduce(state, reasons, args.start, args.end, args.as_of, args.hours * HOUR,
                            (args.platform, args.channel, args.release)), separators=(',', ':')))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, TypeError, AttributeError, OSError, RuntimeError, subprocess.SubprocessError):
        sys.exit('Unavailable or invalid login evidence. No report generated.')

# The public snapshot never receives a release, identifier, reason or raw event.
PUBLIC_COUNTS = dict(success='walletReady', redirectSuccess='redirect', failed='failed',
                     incomplete='interrupted', cancelled='cancelled', timedOut='timedOut',
                     pending='pending', noTerminal='noTerminal', invalid='invalid')
# Subsets of existing outcomes, never additional attempts or raw diagnostics.
BREAKDOWN = ('sendTimeout', 'verifyTimeout', 'otherOtpTimeout', 'nativeAwaitReturn',
             'nativeAfterReturn', 'nativeOtherMissing', 'unknownChannelFailure')
# Explicit allowlist: new private phases must not become public automatically.
# Keep login (wall clock) separate from observed and the overlapping stages.
PUBLIC_TIMINGS = {
    'login', 'observed', 'providerToReady', 'otpSend', 'otpVerify', 'otpToAccount',
    'authConnect', 'connectorFinish', 'authFrame', 'authReply', 'authReplyUnsuccessful', 'sessionFetch',
    'nativeSetup', 'tabCreation', 'callbackToSdk', 'identity', 'account', 'profile',
    'profileFetch', 'sessionCommit', 'homeRender',
}


class PublicDay:
    def __init__(self, start, releases=(), builds=None):
        self.start = start
        self.order = {r:i for i, r in enumerate(releases)}
        self.builds = builds or {}
        self.versions = {}
        self.cells = defaultdict(lambda: (Counter(), defaultdict(list)))

    def add_version(self, receipt, platform, channel, status, measurements, flags, release, install):
        # The public label must originate from a deployment receipt, never client input.
        if release not in self.order:
            release = 'unknown' if release == 'unknown' else 'unrecognized'
        trusted = self.builds.get((platform, release), ())
        version = (install.get('appVersion'), install.get('appBuild'))
        if version not in trusted:
            version = None
        key = platform, release, version
        if key not in self.versions:
            self.versions[key] = PublicDay(self.start)
        self.versions[key].add(receipt, platform, channel, status, measurements, flags)

    def version_groups(self):
        # Only publish observed hours. Keep older unlisted versions in totals.
        rows = []
        per_device = Counter()
        for (platform, release, version), group in sorted(self.versions.items(),
                key=lambda pair: self.order.get(pair[0][1], -1), reverse=True):
            if per_device[platform] >= 16 and release in self.order:
                continue
            per_device[platform] += 1
            short = release[:8] if release in self.order else release
            tag = short if not version else f'{short}@{version[0]}+{version[1]}'
            label = short if not version else f'{version[0]} ({version[1]}) · {short}'
            groups = []
            for p,c,slot in sorted(group.cells):
                if p != platform or slot != -1:
                    continue
                hours = [dict(start=(self.start+h*HOUR)//1000, **group.summary(p,c,h))
                         for h in range(24) if (p,c,h) in group.cells]
                groups.append(dict(platform=p, channel=c, hours=hours, **group.summary(p,c,-1)))
            rows.append(dict(id=tag, label=label, platform=platform, groups=groups))
        return rows

    def add(self, receipt, platform, channel, status, measurements, flags=()):
        if platform not in m.PLATFORMS or not self.start <= receipt < self.start + 24 * HOUR:
            return
        if channel not in m.CHANNELS:
            channel = 'unknown'
        for device in ('all', platform):
            for method in ('all', channel):
                for slot in (-1, (receipt - self.start) // HOUR):
                    counts, times = self.cells[device, method, slot]
                    counts['attempts'] += 1
                    counts[PUBLIC_COUNTS[status]] += 1
                    counts.update(k for k in flags if k in BREAKDOWN)
                    for label, ms in measurements.items():
                        if label in PUBLIC_TIMINGS:
                            times[label].append(ms)

    def summary(self, platform, channel, slot):
        counts, times = self.cells.get((platform, channel, slot), ({}, {}))
        funnel = {}
        if counts:
            funnel = {key: counts[key] for key in ['attempts', *PUBLIC_COUNTS.values(), *BREAKDOWN]}
            funnel['incomplete'] = funnel['interrupted'] + funnel['noTerminal']
        timings = {}
        for key, values in times.items():
            n = len(values)
            timings[key] = dict(n=n, p50Ms=round(statistics.median(values)),
                                minMs=min(values), maxMs=max(values))
            if n >= 20:
                timings[key]['p90Ms'] = sorted(values)[math.ceil(n * .9) - 1]
        return dict(timings=timings, funnel=funnel)

    def export(self):
        return dict(versions=self.version_groups(), groups=[dict(platform=p, channel=c, **self.summary(p,c,-1),
                            hours=[dict(start=(self.start + h * HOUR)//1000,
                                        **self.summary(p,c,h)) for h in range(24)])
                            for p,c,s in sorted(self.cells) if s == -1])
