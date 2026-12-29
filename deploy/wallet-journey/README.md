# Wallet journey operations monitor

This reads only the existing `wallet_journey_timing` and `wallet_provider_return_timing` records in the independent
`ddc-journey-collector-v86` container's Docker logs. It uses the host's existing
Python 3.9+ and local Docker CLI with no packages, new container, network service,
application reload, DB access, or change to collector retention. The one-off
`scripts/summarizeWalletJourneys.js` remains available for older diagnostic inputs.

## How to interpret it

- The latest report is a rolling 30-minute snapshot, **not** a batch to be
  added to preceding snapshots. A flow belongs to the window by the Docker
  receipt time of its initiating event. At startup the monitor replays the
  available 30 minutes once, then tails that container's live stream. The
  20-new-settled-flow trigger is evaluated every 15 seconds and otherwise a
  report is written at five minutes, even with zero samples. On collector
  replacement the new snapshot marks the changed source. No data is silently
  merged across two container identities.
- Group key is journey + initiating platform + channel + release + visibility.
  Unlabelled legacy data stays `unknown`; unregistered release values become
  `unrecognized`. The only reportable release values are full Git SHAs the
  operator copied from trusted release evidence into `DDC_JOURNEY_RELEASES`.
  An incoming prefix resolves only to one uniquely matching trusted full SHA,
  and the report never echoes the prefix itself. A reported client
  value is a telemetry label, not proof of identity or authenticated version.
  A flow marked hidden or backgrounded goes in the hidden cohort.
- Wallet ready is login success. A successful exit via the consent/external
  redirect is `redirectSuccess`, not Wallet ready. Explicit errors,
  cancellations, timeouts, and explicit stops are separate outcomes. A flow without an
  observed terminal is pending until 20 minutes after its start is received,
  then incomplete. A cold start without a login action appears in
  `coldOnly`; it is not evidence of a failed login attempt. Ambiguous
  terminals, mismatched dimensions or chronologically invalid endpoints
  do not count as successes.
- Only a reported `planet_assets_ready` or `planet_invite_ready` settles a
  successful Planet open. The earliest distinct endpoint contributes to
  `open_tap→first_ready`. Ties, ambiguous duplicates and negative intervals
  do not contribute. `signals.exchanged` is a handoff count only.
- Schema 2 preserves p50/p95/max and adds nearest-rank p90. Only real pairs
  contribute. Null means no valid samples. `includesInteraction` marks mixed
  intervals, e.g. popup open through provider notification. Popup open does
  not measure first paint. `observedWait→wallet_ready` and
  `observedWait→login_redirect_done` are separate per-flow lower bounds.
  Add only the known waits on both sides of user input. For OTP, add the
  send roundtrip to verify-start through completion. For popup, use
  action through popup open and authenticated notification through completion.
  For redirect, use action through provider start and return navigation
  through completion. For native, exclude connect-start through connect-return.
  Missing steps and the optional provider chooser (`other`) yield no inferred
  total. The exact selection time inside an external page is unknown.
- `signals.recoveredAfterConnectorTimeout` counts eventual completion after
  a nonterminal connector timeout. `failureRate` divides explicit errors
  and terminal timeouts by settled attempts with those results or success.
  It excludes cancellations, cold-only, invalid, pending and incomplete flows.
  Set `DDC_JOURNEY_RELEASES` in oldest-to-newest order. `deltaMs` and
  `failureRateDelta` compare with the previous listed release observed
  for the same platform, channel, journey and visibility in this window.
  Positive latency deltas mean slower. Always compare sample counts.
- This is observed telemetry, not a census. Read the source bounds, input
  counters and report freshness before comparing groups. Docker rotation
  may shorten replay, and the first log after the requested boundary could
  mean either no traffic or missing history. The monitor marks retention
  coverage unverified rather than reporting that unobserved traffic was
  zero. Restart restores retained flows without keeping individual keys on
  disk. Deleted/rotated intervals and receipt time of replays lost to
  retention cannot be reconstructed from the aggregate.

## Local verification

```sh
python3 deploy/wallet-journey/test_summarize.py
python3 deploy/wallet-journey/test_docker.py
```

The second check is optional, creates only a uniquely named network-isolated
local container using the already cached `node:22-alpine` image (no pull),
and removes that exact container. It exercises real Docker stdout history,
live follow, deduplication, both report triggers, monitor restart, and source
replacement. It does not send app or production traffic.

## Approved-host enablement

This is a standalone systemd unit for the **existing authorized Wallet collector
host**, not a step in the main API cutover. The host release operator should
verify the merged checkout SHA and files, confirm there is one running
`ddc-journey-collector-v86` with the expected image and normal Docker log
access, verify `/usr/bin/python3` is at least 3.9 and `docker` resolves
on the system service PATH. Do not create a second reader if there is already
an enabled unit of this name. If the next collector uses a different name,
set the exact source with the service's documented `--container` argument
in the operator's reviewed unit revision. Never fall back to the main API.

Using the existing authorized host-change channel, the operator stages the
two merged files, plus the optional nonsecret environment file containing
`DDC_JOURNEY_RELEASES="FULL_SHA_OF_DEPLOYED_WEB FULL_SHA_OF_OTHER_APPROVED_CLIENT"`
with real 40-hex values (omit unavailable releases). Example host steps, from
the approved checkout:

```sh
install -D -m 0644 deploy/wallet-journey/summarize.py /opt/ddc/wallet-journey/summarize.py
install -D -m 0644 deploy/wallet-journey/ddc-wallet-journey-monitor.service /etc/systemd/system/ddc-wallet-journey-monitor.service
systemd-analyze verify /etc/systemd/system/ddc-wallet-journey-monitor.service
systemctl daemon-reload
systemctl enable --now ddc-wallet-journey-monitor.service
systemctl is-active ddc-wallet-journey-monitor.service
journalctl -u ddc-wallet-journey-monitor.service -n 10 --no-pager
```

Confirm `/var/lib/ddc-wallet-journey-monitor/latest.json` is mode 0600 and
refers to the verified collector, and that its `asOf` advances within the
five-minute interval (plus poll allowance). Verify an actual known client
observation or report zero observed and the coverage limitations. No bearer,
ticket, address, flow UUID or unaudited release string should appear in the
file or in monitor journal lines. The unit writes one JSON cohort per journal
line, then one report receipt; inspect timestamps and joins by `asOf`.
The root-only atomic latest file is authoritative. Journal history follows
the host's existing retention. Alert to the existing host-monitoring channel
on inactive service, stale `asOf` (>6 minutes), or nonzero capacity drops,
not on a quiet sample window. The host monitor binding is an enablement check,
not asserted to exist merely because this unit is installed.

Rollback is `systemctl disable --now ddc-wallet-journey-monitor.service`
followed by removing only the installed candidate unit and its monitor files
(or restoring their prior verified versions), then `systemctl daemon-reload`.
No collector, API process, route, or log driver should restart. Preserve
aggregate receipts if needed for the change record.

## Offline or side-by-side snapshot

Use the trusted release list above. Feed Docker timestamped JSONL from the
last 30 minutes to the same reducer. The report contains aggregate rows only.
For unprefixed JSONL, receipt time defaults to now, so use it only with
fresh events. For a release overlap, explicitly combine the two approved
timestamped collector streams on stdin. No container is opened by this mode.

```sh
python3 -I deploy/wallet-journey/summarize.py --stdin < collector.jsonl
```

## Private login comparisons

Run on the collector host with its existing read-only Docker access. Keep the
output private. No changes to the running collector, database or Status page.
Set DDC_JOURNEY_RELEASES to space-separated trusted Wallet commit SHAs. An
unregistered label is grouped as unrecognized, a missing one as unknown.
Use timezone-aware ISO timestamps. The end is exclusive.

```sh
umask 077
python3 -B login_report.py --docker --start 2026-12-16T12:45:00+08:00 \
  --end 2026-12-18T12:45:00+08:00 --as-of 2026-12-18T13:05:00+08:00 \
  --hours 24 > report.json
python3 -B login_view.py < report.json > report.html
python3 -B -m unittest test_login_report test_summarize
```

Without --docker, pipe Docker timestamped records to stdin. Use --platform,
--channel and --release together to restrict cohorts. Repeat a flag to select
several values. The offline HTML filters show adjacent builds separately.
Each row uses its own attempt count, observed wait median and nearest-rank
P90 (20+ timed samples). Never average those percentiles across rows.
Review partial, firstLog and invalidEvents before making comparisons.

Set --hours 1 for hourly groups. Set --as-of to the end to reproduce a snapshot
or allow 20 extra minutes for late outcomes. Results count login_action once
per flow and distinguish explicit incomplete, no terminal after 20 minutes,
pending, timeout, cancellation, failure, redirect, Wallet and conflicting
signals. Details contain an allowlisted phase/reason, last observed stage
and background observation. Missing telemetry cannot prove user cancellation,
provider failure, app termination or a network outage.

### Operations login report
Install login_report.py, summarize.py, ops_report.py and a reviewed Wallet release list in /opt/ddc/wallet-journey. Use the matching frontend experience.py timer. Install ddc-ops-report.socket and its service, enable the socket, and include ops-report.nginx only in the production admin virtual host. One protected read per report request checks the bearer using the existing ops middleware on loopback. Require an explicit verified admin role and reject demo, invalid or expired sessions. The server returns only the latest 24 hourly aggregates. Do not expose the report directory. Revert the admin route and disable the socket before reverting the timer.

### Sign-in diagnostic subsets

The private report adds optional row-level `breakdown` counts. The Status reader
uses the same counters in each 24-hour and hourly group. Never add them to
attempts or outcomes. Older snapshots without these fields have no breakdown.

- `sendTimeout`, `verifyTimeout` and `otherOtpTimeout` partition email OTP
  timeouts by explicit phase. The last includes missing or conflicting evidence.
  Request durations include error responses. They do not measure inbox delivery.
- `nativeAwaitReturn` means the last checkpoint was native_connect_start.
  `nativeAfterReturn` means a return or a downstream identity/account checkpoint
  was observed. `nativeOtherMissing` covers the other native attempts without
  an end record after 20 minutes. None of these proves abandonment or a provider fault.
- `unknownChannelFailure` is a subset of failures without a reported method.
  Do not assign those attempts to a provider based on the platform.

### Native sign-in checkpoints in the protected operations report

Only the admin snapshot includes per-row `stageStats` (checkpoint → [flows,
median milliseconds since login_action]) and `traces` (status, allowlisted
reason, ordered [checkpoint, elapsed milliseconds] pairs). Each flow is one
attempt, not a unique user. At most three recent valid attempts per cohort,
100 across the report. No flow IDs or absolute event times are exposed.
Offsets include interaction. Do not add them to observed loading time.

Native-only events need the 40-character release. `native_tab_created`
indicates native tab creation, not provider content rendering.
`native_callback_received` marks the inbound callback before SDK resolution.
`native_foreground` and `native_restart_seen` are lifecycle observations only.
A restart does not prove process death, cancellation or login failure.
Exact replay retains the earliest receipt and contributes once. Conflicting
events are not trusted for elapsed-time measurement. The collection window
is 20 minutes. Old builds do not have these markers.

For successful native sign-ins, `profileFetch` spans the actual /users/me
call only (no sample when the fresh verified profile suffices). `sessionCommit`
spans authLogin through account_ready, including local session handling. It
does not certify durable storage. `homeRender` spans account_ready through
wallet_ready. The older `profile` interval overlaps these first two phases.
Do not sum medians or treat absent checkpoints as zero.

Deploy the reader and monitor before enabling new collector stages. Check
that the active standalone collector uses the updated route and accepts a
native diagnostic batch without accepting additional arbitrary fields.

Private rows expose `nativeEvidence` for the same platform, channel and build.
`first/<category>` counts the first reported native rejection once per login flow.
`retry/<category>/<outcome>` counts a retry and the flow's current outcome.
A missing first marker uses `unknown`. Conflicting markers count only as
`ambiguousFirst` for this analysis. Replay of the same event is deduplicated.
These diagnostics never end a login, change the outcome, or enter public groups.

For failed or unfinished flows, `<outcome>/<checkpoint>` is the furthest
observed milestone. Background, foreground, restart and elapsed bands are
overlapping subsets. Elapsed time includes interaction. Missing events cannot
establish cancellation, network failure or failure to open the browser.
Old releases may only report the start. Deploy the reader and collector
before shipping a native client that sends new stages.

### Automated login guard

Install guard.py, db_perf.cjs, login_alerts.py alongside the current login_report.py, summarize.py and releases.txt in /opt/ddc/wallet-journey. Install the matching ops_report.py and restart ddc-ops-report.service if active. Install ddc-login-guard.service and .timer under /etc/systemd/system, run systemctl daemon-reload, systemctl start ddc-login-guard.service and systemctl enable --now ddc-login-guard.timer. On a login worker rotation, update the service worker argument to the new verified Web3Auth container and run once before retiring the old worker. A missing worker is an error. Stop the timer and restore the prior private report handler for rollback.

The timer checks every 15 minutes. Read the private sign-in report or journalctl -u ddc-login-guard. Only aggregate results go to /run/ddc-login-guard/current.json. An unavailable snapshot is marked stale after 25 minutes. The guard compares adjacent 6h and 24h windows ending 30 minutes before the quarter-hour, skips unclassified releases and does not combine percentiles. Per side require 30 attempts for rates, 20 timings for P50 and 50 for P90. Alert on at least 10 percentage points and three standard errors, or 25% and at least 1s overall or 500ms per stage. Separate worker HTTP cohorts count 201 new and 200 returning over up to 6h since deployment. Alert on 3 server errors or median above 750/500ms respectively with 10 samples. These are requests, not unique users.

The query guard inspects plans without running user lookups, checks required indexes and samples current database waits. A sequential plan is a risk, not proof of a specific slow request. Shorter completed queries may be missed. Inspect each warning transition in the system journal. No external notifications or identity data are sent.

### Private callback and session diagnostics

Deploy the readers before the collector and update clients last. Existing events
without the new fields remain valid. Keep updated readers through rollback until
the new records have aged out of the reporting window.

- `callbackEvidence` counts Web flows. `timeout` is an explicit connector or login
  timeout on a flow with return evidence. `lateSuccess` and `lateFailure` describe
  its final outcome after connector timeout. `noCallback` means a dispatch with no
  recorded reply by a terminal or the 20-minute watermark. Open observations
  remain pending. Device signals during the wait can overlap and do not assign
  responsibility. Successful `authReply`, `authReplyFailed` and
  `authReplyTimedOut` include only measured pairs. A reply after a terminal
  counts as `afterTerminal` and never changes the original outcome.
- Native retries remain one login. If a retry marker or second attempt is
  present, exclude native pairs and observed wait rather than joining attempts.
- `deliveryRows` counts diagnostic hints attached to later deliveries once per
  flow and stage. It cannot count losses with no later delivery. Request IDs for
  profile, OTP and account responses stay only in private collector logs.
- `sessionRows` is independent of sign-in attempts. The guard compares matching
  platform, channel, version and entry in complete windows. Verification errors
  and restoration timeouts use 30+ starts per window. Timing comparisons need
  20+ samples per window. Missing observations do not imply an explicit failure.

### Paired client and server durations (private, read-only)

Run in this directory on the approved host. Set COLLECTOR and API to the matching
local containers and include the separate OTP worker only when used. Supply a
complete UTC interval with padding for delayed client delivery. Stream once per
container. Do not copy, print or persist source logs.

```sh
set -o pipefail
{
  for name in "$COLLECTOR" "$API" ${OTP:+"$OTP"}; do
    docker logs --timestamps --since "$FROM" --until "$TO" "$name" 2>/dev/null || exit 1
  done
} | python3 -B request_join.py
```

Discard results on pipeline failure. Use a shorter interval if the bounded join
exceeds capacity. Each stage groups 2xx and non-2xx responses separately.
Values are [paired count, median milliseconds]. An empty group means no usable
pairs. Collector IDs are untrusted diagnostic hints, never proof of identity.
Require a unique client pair and exactly one completed API request with the same
request ID, method and route. Reject repeated, reversed or inconsistent pairs.
The residual outsideServerMs is computed per request and includes client work,
transport, ingress and time before server instrumentation. SMTP is a subset of
send handling. Only fields from the same request are included. Its overlapping
spans must not be added together. This does not measure inbox delivery.

For explicit OTP timeouts inspect timeoutEvidence separately. It requires a
unique email_otp_received matching the operation and anonymous flow, plus a
unique API completion or interruption. requestId means the client also received
the matching request ID. flowHint means no ID was observed by the client.
Neither proves causation. Only the timeout view coalesces identical client
checkpoint replays. Conflicting measurements, duplicate ingress or repeated
server completions still disqualify a match. Do not add these counts to stages. An interrupted
request may still finish SMTP later. Entry includes middleware and is not a
queue measurement. No DNS, TCP, TLS, proxy queue or response-body split is
available from this join. Missing evidence never proves the API was not reached.

Current-window guard checks run alongside the 6h and 24h comparisons even without a matching previous release. Initial review thresholds use 20 samples for median and 50 for P90. Median/P90 limits in seconds are 8/20 for observed loading, 8/15 for auth reply and 5/10 for OTP sending. The guard flags rates at or above 20% with at least 30 relevant observations. Missing terminals and unclassified channels or releases use valid attempts. Unclassified failures use explicit failures. Errors include explicit failures and timeouts. Two hours without a valid login action receipt indicates stale evidence or quiet traffic. Check collector activity and demand before attributing a cause. These warnings do not change login behavior. They use the existing journal and private report, with aggregate counts in currentChecks. External delivery still requires separate verification.

### Email-code transport timings
The collector keeps optional network measurements in a separate otpNetworks list.
request_join reports count and median for each visible field on unique, matched
request IDs only. fetchToHeadersMs and headersToDoneMs use browser elapsed time.
dnsMs, tcpMs, tlsMs, requestToFirstByteMs and downloadMs use Resource Timing.
These intervals overlap with browser elapsed time and server work. Do not add them.
Missing (-1) and measured zero are distinct. Timeouts before headers are censored,
and flow-only timeout evidence stays separate. No URL or request body is collected
by this feature. expose_timing.py limits Timing-Allow-Origin to the approved
origins for the two OTP POST routes and rejects partial configurations.

### Login release receipts

Deploy release_registry.py with the summary tools. The scheduled report and guard read
the same successful Wallet web cutovers (active marker, zero cutover.code, full
plan.source) and the current official Android download (latest.apk, android-latest.json,
matching digest and production diagnostics). Keep releases.txt for legacy builds.
After verifying a published store build and its signature, generate the receipt with
`python3 release_registry.py ios App.ipa VERSION BUILD SHA256` or the Android
equivalent for an AAB/APK. Install its JSON output atomically in the operator-owned
/opt/ddc/wallet-journey/native-releases/ directory with a unique name per build.
Retain the receipt when rotating downloads. Never register a local build as published.

Private rows include reported appVersion, appBuild and installSource when available.
These are diagnostic hints and cannot authorize operations. Public build labels
require a release receipt. Old missing data remains unknown, and a received but
unregistered release is distinct. Version comparisons are within one platform.

### Unified Wallet observer

The authenticated GET /api/ops/wallet-login-report continues to return guard.warnings for
the existing admin UI. The extra fields below are private. Never copy a guard snapshot
into the public experience feed. The signal labels describe observations, not causes.

| Field | What to inspect |
| --- | --- |
| guard.currentChecks | Counts and denominators for active 6h and 24h checks. Platform-wide explicitFailures includes builds with unknown versions or channels. |
| guard.lcp24h | Foreground document samples by platform, including unsupported and unobserved counts. P75 needs 20 valid values. A full, non-overflowing window above 2500 ms raises a warning. |
| guard.chain | Configured Wallet node, node heights and times, common checkpoint, hash agreement, bridge landing status and warnings. |

Native reports already include SDK start, browser launch, callback, foreground, restart,
retry, sign-in, profile, session and home checkpoints. The guard reports the most
advanced observed step on attempts without a terminal after 20 minutes. The existing
threshold is at least 30 valid attempts and at least 20% of them in the same category.
A providerOnly warning calls for checking SDK start and telemetry delivery. A tabSeen
warning calls for checking browser return and restart evidence. Neither proves a crash.
Compare the authenticated report's nativeEvidence and deliveryRows before changing login.

#### Rollout and verification

1. Install vitals.py alongside guard.py, login_report.py and summarize.py. Update
   ops_report.py and restart the existing report process. Leave the report socket
   and authentication policy unchanged. The login guard retains its Unix-only sandbox.
2. Update the standalone journey collector to use the matching journeyTiming route and
   timingLog serializer. Verify a test document posts a singleton text/plain array and
   creates one wallet_page_vital record with no login or Planet outcome. Keep the
   existing login and Planet tests passing before enabling clients.
3. Bundle page-lcp.mjs into the Wallet entry point and call once early in a foreground
   document. Use the current build's full Git SHA, platform and existing collector URL.

   ~~~js
   import { observePageLcp } from './page-lcp.mjs';
   observePageLcp({ platform, release, endpoint: apiBaseUrl.replace(/\/$/, '') + '/app/journey-timing' });
   ~~~

   This is a separate Wallet build step. Installing the backend alone does not activate
   browser measurements. The module uses the last buffered LCP candidate at interaction
   or hide. It measures the document, not a SPA transition or time until Wallet accepts
   input. Do not inject it into a third-party page. Unsupported engines are counted
   separately. A missing sample is never converted to zero. The private aggregation
   uses collector receipt time and excludes conflicting duplicate page IDs.
4. Install chain_health.py in /opt/ddc/wallet-journey and the ddc-chain-observer service
   and timer in /etc/systemd/system. Set DDC_WALLET_NODE in /etc/ddc-chain-observer.env
   to the deployed Wallet RPC label (alpha, explorer, or testnet). Confirm this with
   each client release. This is configuration, not automatic detection of a user's RPC.
   Run a read-only check first, then enable the timer on the monitoring host.

   ~~~sh
   python3 -IB /opt/ddc/wallet-journey/chain_health.py --wallet alpha
   systemctl daemon-reload
   systemctl enable --now ddc-chain-observer.timer
   systemctl start ddc-chain-observer.service
   ~~~

   Check guard.chain after the first run and alert on a missing snapshot if enabled.
   Snapshots become stale after 15 minutes. The five-minute probe has no Docker access
   or signing credentials. It reads chain ID, latest block, and hashes 64 blocks behind
   the lower Wallet/Explorer head. This depth is a comparison margin, not a finality
   guarantee. The two nodes can share an ID and genesis and still have divergent
   histories. A bridge page without the maintenance notice is unverified. Confirm
   settlement separately before moving funds. No result switches an RPC or sends a transaction.

To roll back, disable the client call before reverting the collector. Disable the chain
timer, remove its snapshot, and restore the previous guard and report reader together.
Keep the login, SSO and account services running throughout.
