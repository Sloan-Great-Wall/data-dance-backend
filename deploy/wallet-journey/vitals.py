"""Private document timing, separate from the login funnel."""
from collections import defaultdict
import math
import summarize as m


class Pages:
    def __init__(self):
        self.samples = {}
        self.full = False

    def record(self, event, received):
        if not isinstance(event, dict) or set(event) != {'platform','stage','flow','release','lcpMs'}:
            return
        key, platform, value = event['flow'], event['platform'], event['lcpMs']
        if not (event['stage'] == 'page_lcp' and isinstance(key, str) and m.FLOW.fullmatch(key)
                and isinstance(platform, str) and platform in m.PLATFORMS
                and isinstance(event['release'], str) and m.RELEASE.fullmatch(event['release'])
                and (type(value) is int and 0 < value <= 120000 or value in ('unsupported','unobserved'))):
            return
        if key in self.samples:
            first, existing = self.samples[key]
            item = (platform, value, event['release'])
            self.samples[key] = min(first, received), item if existing == item else None
        elif len(self.samples) < m.MAX_FLOWS:
            self.samples[key] = received, (platform, value, event['release'])
        else:
            self.full = True

    def summary(self, start, end):
        cohorts = defaultdict(list)
        for received, item in self.samples.values():
            if item and start <= received < end:
                cohorts[item[0]].append(item[1])
        result = {}
        for platform, values in cohorts.items():
            observed = sorted(v for v in values if type(v) is int)
            n = len(observed)
            result[platform] = dict(n=n, unsupported=values.count('unsupported'),
                unobserved=values.count('unobserved'),
                p75Ms=observed[math.ceil(.75*n)-1] if n >= 20 and not self.full else None)
        return dict(platforms=result, overflow=self.full)
