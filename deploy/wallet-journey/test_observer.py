import json
import unittest
from unittest.mock import patch

import chain_health as chain
import guard
import login_report
import ops_report
import summarize as m
from test_login_report import record
from test_summarize import T, RELEASE, event, flow
from vitals import Pages


def vital(i, value, **kw):
    page = dict(flow=flow(i), stage='page_lcp', platform='web', lcpMs=value, release=RELEASE)
    page.update(kw)
    return (m.date(T)+' '+json.dumps(dict(event='wallet_page_vital', pageVital=page))).encode()


class Observer(unittest.TestCase):
    def test_page_samples_do_not_enter_login_or_reveal_identifiers(self):
        samples = [vital(i, i*200) for i in range(1,21)]
        pages = Pages()
        lines = samples + [samples[0], vital(22, 'unsupported'), vital(23, 'unobserved'),
                           vital(24, True), vital(25, 999, url='private'), vital(27, 10), vital(27, 9),
                           record(event(1,'login_action'), event(1,'wallet_ready',T+100))]
        state, _ = login_report.read(lines, T, T+m.WAIT, [RELEASE], pages)
        self.assertEqual(len(state.flows), 1)
        self.assertEqual(state.invalid_rows, 0)
        summary = pages.summary(T, T+1)
        self.assertEqual(summary['platforms']['web'], dict(n=20,p75Ms=3000,unsupported=1,unobserved=1))
        self.assertNotIn(flow(1), str(summary))
        self.assertNotIn(RELEASE, str(summary))
        self.assertFalse(pages.summary(T+1,T+2)['platforms'])
        snapshot = dict(lcp24h=summary, database={'status':'ok'}, login=dict(alerts=[]),
                        api=guard.api_summary([],0))
        self.assertIn('web/24h/slow_lcp_p75', guard.signals(snapshot))
        summary['partial'] = True
        self.assertNotIn('web/24h/slow_lcp_p75', guard.signals(snapshot))

    def test_platform_without_version_or_method_and_native_gaps(self):
        lines = []
        for n in range(30):
            lines.append(record(event(n,'login_action',platform='android'),
                                event(n,'provider_start',platform='android')))
            lines.append(record(event(40+n,'login_action',platform='ios'),
                                event(40+n,'login_failed',T+50,platform='ios')))
        end = T+6*guard.HOUR
        state, reasons = login_report.read(lines,T,end,[RELEASE])
        rows = login_report.reduce(state,reasons,T,end,end,6*guard.HOUR,(None,)*3)['rows']
        result = guard.current_checks(rows,end,6)
        self.assertEqual(result['android/all/6h/noTerminal/providerOnly'],dict(hits=30,total=30))
        self.assertNotIn('android/all/6h/explicitFailures',result)
        self.assertEqual(result['ios/all/6h/explicitFailures'],dict(hits=30,total=30))
        self.assertNotIn('ios/all/6h/missing',result)

    @patch.object(chain, 'bridge', return_value='maintenance')
    @patch.object(chain, 'rpc')
    def test_same_id_different_histories(self, rpc, _):
        def answer(node, method, params):
            if method == 'eth_chainId':
                return '0xaddc'
            height = params[0]
            if height == 'latest':
                height = '0x104' if node == 'explorer' else '0x100'
            return dict(number=height, timestamp=hex(T//1000), hash='0x'+('a' if node=='explorer' else 'b')*64)
        rpc.side_effect = answer
        result = chain.probe('alpha', T//1000)
        self.assertEqual(result['checkpoint'],192)
        self.assertEqual(result['walletMatches'],dict(explorer=False,testnet=True))
        self.assertEqual(result['warnings'],['bridge_maintenance','wallet_explorer_diverged','wallet_matches_testnet'])
        self.assertNotIn('0x', str(result))
        later = chain.probe('explorer', T//1000+300, result)
        self.assertIn('explorer_not_advancing',later['warnings'])
        self.assertIn('alpha_stale',later['warnings'])
        self.assertNotIn('wallet_explorer_diverged',later['warnings'])

    @patch.object(chain, 'bridge', side_effect=TimeoutError('secret'))
    @patch.object(chain, 'rpc', side_effect=ValueError('secret'))
    def test_no_false_success_or_leak_on_partial_failures(self, *_):
        result = chain.probe('alpha', 300)
        self.assertEqual(result['walletMatches'],{})
        self.assertIn('alpha_unavailable',result['warnings'])
        self.assertNotIn('secret',str(result))
        with self.assertRaises(ValueError):
            chain.probe('https://unreviewed.invalid', 300)

    @patch.object(ops_report, 'login_summary', return_value=None)
    @patch.object(ops_report, 'CHAIN')
    def test_stale_chain_does_not_appear_healthy(self, path, _):
        path.stat.return_value.st_mtime = 0
        result = ops_report.guard_summary()
        self.assertIn('chain/stale',result['warnings'])
        self.assertIn('login_guard_unavailable',result['warnings'])
        path.read_bytes.assert_not_called()

    @patch.object(ops_report, 'CHAIN')
    @patch.object(ops_report, 'GUARD')
    def test_one_private_report_filters_chain_data(self, login, chain_file):
        now = int(ops_report.time.time())
        login.stat.return_value.st_mtime = now
        login.read_text.return_value = json.dumps(dict(at='now',warnings=[],lcp24h={'partial':True},
            login=dict(comparisons={},currentChecks={'android/all/6h/missing':dict(hits=8,total=32)})))
        chain_file.stat.return_value.st_mtime = now
        chain_file.stat.return_value.st_size = 300
        record = dict(at=now, wallet='alpha', nodes=dict(alpha=dict(chainId=44508,height=100,timestamp=now,
            detail='private')), checkpoint=36, walletMatches=dict(explorer=False),
            bridge='maintenance',warnings=['wallet_explorer_diverged'], raw='private')
        chain_file.read_bytes.return_value = json.dumps(record).encode()
        result = ops_report.guard_summary()
        self.assertTrue(result['lcp24h']['partial'])
        self.assertNotIn('private',str(result))
        self.assertIn('android/all/6h/missing',result['currentChecks'])
        self.assertIn('chain/wallet_explorer_diverged',result['warnings'])
        chain_file.read_bytes.return_value = b'{}'
        self.assertIn('chain/unavailable',ops_report.guard_summary()['warnings'])

    def test_document_budget_and_insufficient_coverage(self):
        pages = Pages()
        with patch.object(m, 'MAX_FLOWS', 1):
            for n in range(2):
                pages.record(json.loads(vital(n, 8000).split(b' ',1)[1])['pageVital'], T)
        s = pages.summary(T,T+1)
        self.assertTrue(s['overflow'])
        self.assertIsNone(s['platforms']['web']['p75Ms'])
