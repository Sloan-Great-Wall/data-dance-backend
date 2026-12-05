from unittest import TestCase, main
from check_login import signals
from summarize import FOUR_HOURS, Journeys, date
from test_summarize import T, event, ingest


class FourHourTests(TestCase):
    def test_attempt_cohort_and_threshold(self):
        state = Journeys(set(), FOUR_HOURS)
        start = T - FOUR_HOURS + 1
        for n, duration in enumerate([30_000, 30_001]):
            ingest(state, event(n, 'login_action', start), received=start)
            end = event(n, 'wallet_ready', start + duration)
            ingest(state, end, end, received=start + duration)
        ingest(state, event(4, 'login_start'), event(5, 'login_action'))
        ingest(state, event(6, 'login_action', start - 2), received=start - 2)
        self.assertEqual(state.reduce(T)[0][0]['started'], 2)
        row, = state.reduce(T, window=FOUR_HOURS, attempts_only=True)[0]
        self.assertEqual((row['started'], row['outcomes']['pending'], row['over30s']), (3, 1, 1))
        self.assertEqual(row['spans']['login_action→wallet_ready']['p95Ms'], 30_001)
        self.assertNotIn('flow', row)

    def test_alert_samples_staleness_and_recovery(self):
        state = Journeys(set(), FOUR_HOURS)
        for n in range(5):
            ingest(state, event(n, 'login_action'), event(n, 'wallet_ready' if n < 3 else 'login_failed', T+31_000))
        now = T + 31_001
        report = {'asOf': date(now), 'windowStart': date(now-FOUR_HOURS), 'input': {'droppedAtCapacitySinceAttach': 0},
                  'rows': state.reduce(now, window=FOUR_HOURS, attempts_only=True)[0]}
        self.assertEqual(signals(report, now, 2, 90, 30_000)[0]['signal'], 'login_success_low')
        self.assertEqual(signals(report, now, 2, 90, 30_000)[1]['signal'], 'login_slow')
        self.assertEqual(signals(report, now, 2, 60, 31_000), [])
        self.assertEqual(signals(report, now, 6, 90, 30_000), [])
        report['lastEventAt'] = date(now - 901_000)
        self.assertEqual(signals(report, now, 6, 90, 30_000, 15), ['expected_journey_events_missing'])
        self.assertEqual(signals(report, now+400_000, 2, 90, 30_000), ['report_stale'])


if __name__ == '__main__':
    main()
