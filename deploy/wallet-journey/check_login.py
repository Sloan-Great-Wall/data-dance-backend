#!/usr/bin/env python3
"""Read the private four-hour snapshot; exit nonzero on actionable signals."""
import argparse
import json
import time
from datetime import datetime
from pathlib import Path


def millis(value):
    return int(datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp() * 1000)


def signals(report, now, minimum, success_floor, p95_limit, expected_gap_minutes=0):
    as_of = millis(report['asOf'])
    if not 0 <= now - as_of <= 360_000:
        return ['report_stale']
    if as_of - millis(report['windowStart']) != 4 * 3_600_000:
        return ['wrong_window']
    if report['input']['droppedAtCapacitySinceAttach']:
        return ['telemetry_capacity_loss']
    alerts = []
    if expected_gap_minutes:
        last_event = report['lastEventAt']
        if last_event is None or as_of - millis(last_event) > expected_gap_minutes * 60_000:
            alerts.append('expected_journey_events_missing')
    for row in report['rows']:
        outcomes = row['outcomes']
        settled = sum(outcomes[key] for key in ('success', 'failed', 'timedOut', 'incomplete'))
        span = row['spans'].get('login_action→wallet_ready', {})
        cohort = {key: row[key] for key in ('platform', 'release', 'channel', 'visibility')}
        if settled >= minimum and outcomes['success'] * 100 < success_floor * settled:
            alerts.append(dict(cohort, signal='login_success_low', settled=settled, success=outcomes['success']))
        if span.get('samples', 0) >= minimum and span['p95Ms'] > p95_limit:
            alerts.append(dict(cohort, signal='login_slow', samples=span['samples'], p95Ms=span['p95Ms']))
    return alerts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('report', type=Path)
    parser.add_argument('--minimum', type=int, default=20)
    parser.add_argument('--success-floor', type=float, default=90)
    parser.add_argument('--p95-ms', type=int, default=30_000)
    parser.add_argument('--expected-gap-minutes', type=int, default=0,
                        help='Alert for absent input only when traffic is independently expected (0 disables).')
    args = parser.parse_args()
    if args.minimum < 1 or not 0 <= args.success_floor <= 100 or args.p95_ms < 1 or not 0 <= args.expected_gap_minutes <= 240:
        parser.error('invalid alert thresholds')
    try:
        alerts = signals(json.loads(args.report.read_text()), time.time_ns() // 1_000_000,
                         args.minimum, args.success_floor, args.p95_ms, args.expected_gap_minutes)
    except (ValueError, AttributeError, TypeError, KeyError, OSError, OverflowError):
        alerts = ['report_unavailable']
    print(json.dumps({'event': 'wallet_login_health', 'alerts': alerts}, separators=(',', ':')))
    return int(bool(alerts))


if __name__ == '__main__':
    raise SystemExit(main())
