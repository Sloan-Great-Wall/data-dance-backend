#!/usr/bin/python3 -I
"""Forced command for an enrolled, read-only operations identity."""
import json
import os
import stat
import sys
from datetime import datetime, timezone


def main():
    if len(sys.argv) != 1:
        return 2
    path = '/var/lib/ddc-wallet-journey-monitor/login-4h.json'
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd) as handle:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o600:
            raise ValueError
        report = json.load(handle)
    as_of = datetime.fromisoformat(report['asOf'])
    age = (datetime.now(timezone.utc) - as_of).total_seconds()
    if not 0 <= age <= 360:
        raise ValueError
    if (as_of - datetime.fromisoformat(report['windowStart'])).total_seconds() != 4 * 3600:
        raise ValueError
    aggregate = {k: report[k] for k in ('asOf', 'windowStart', 'input', 'lastEventAt', 'rows')}
    aggregate['source'] = {k: report['source'][k] for k in
                           ('createdAt', 'changedSincePrevious', 'firstLogOnAttachOrLive', 'retentionCoverage')}
    print(json.dumps(aggregate, separators=(',', ':')))
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (ValueError, TypeError, KeyError, OSError):
        sys.exit('fresh four-hour login report unavailable')
