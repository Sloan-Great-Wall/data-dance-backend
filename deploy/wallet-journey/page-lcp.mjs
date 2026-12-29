// Bundle with the Wallet bootstrap. No cookies, DOM content, element URLs or login flow IDs.
let started = false;
export function observePageLcp({ platform, release, endpoint }) {
  if (started || typeof document === 'undefined' || document.visibilityState !== 'visible' ||
      document.prerendering || !['web', 'android', 'ios'].includes(platform) ||
      !/^[a-f0-9]{40}$/.test(release)) return;
  started = true;
  try {
    const flow = crypto.randomUUID();
    let observer, last, done = false;
    const remember = records => {
      for (const entry of records) last = Math.round(entry.startTime);
    };
    const hide = () => { if (document.hidden) finish(); };
    const input = ['keydown', 'pointerdown', 'scroll', 'pagehide'];
    function finish() {
      if (done) return;
      done = true;
      document.removeEventListener('visibilitychange', hide);
      for (const type of input) window.removeEventListener(type, finish, true);
      if (observer) {
        remember(observer.takeRecords());
        observer.disconnect();
      }
      const lcpMs = !observer ? 'unsupported' :
        last > 0 && last <= 120000 ? last : 'unobserved';
      void fetch(endpoint, {
        method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer',
        redirect: 'error', keepalive: true, headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify([{ stage: 'page_lcp', platform, release, flow, lcpMs }])
      }).catch(() => {});
    }
    if (!globalThis.PerformanceObserver?.supportedEntryTypes?.includes('largest-contentful-paint')) {
      finish();
      return;
    }
    observer = new PerformanceObserver(list => remember(list.getEntries()));
    observer.observe({ type: 'largest-contentful-paint', buffered: true });
    document.addEventListener('visibilitychange', hide);
    for (const type of input) window.addEventListener(type, finish, { capture: true, passive: true });
  } catch { /* Optional diagnostics cannot block Wallet startup. */ }
}
