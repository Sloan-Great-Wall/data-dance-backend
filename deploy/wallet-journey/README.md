# Wallet journey operations monitor

This reads the existing `wallet_journey_timing` and `wallet_provider_return_timing` records in the independent
`ddc-journey-collector-v85` container's Docker logs. It uses the host's existing
Python 3.9+ and local Docker CLI with no packages, new container, network service,
application reload, DB access, or change to collector retention. The one-off
`scripts/summarizeWalletJourneys.js` remains available for older diagnostic inputs.

## How to interpret it

- The latest report is a rolling 30-minute snapshot, **not** a batch to be
  added to preceding snapshots. A flow belongs to the window by the Docker
  receipt time of its initiating event. At startup the monitor replays the
  configured history once, then tails that container's live stream. The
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
- Planet's last observed success is handoff exchange, **not** interactive
  assets. No total from Wallet cold start to interactive Planet assets is
  inferred. Only stages within the same anonymous flow pair. Exact replay
  is counted once, conflicting event values are not averaged. Percentiles
  use nearest rank on observed client-ms pairs, never on missing stages.
  Empty sample sets report null. The segment counts include only observable
  pairs and can differ from the outcome counts.
- For Web logins, the monitor pairs return diagnostics from standalone or mixed
  batches with the initiating flow. Paired return spans require matching platform,
  channel and registered release. Connector timeout is a timing boundary and a
  later connector-ready event can still be followed by a successful login.
- This is observed telemetry, not a census. Read the source bounds, input
  counters and report freshness before comparing groups. Docker rotation
  may shorten replay, and the first log after the requested boundary could
  mean either no traffic or missing history. The monitor marks retention
  coverage unverified rather than reporting that unobserved traffic was
  zero. Restart restores retained flows without keeping individual keys on
  disk. Deleted/rotated intervals and receipt time of replays lost to
  retention cannot be reconstructed from the aggregate.

## Four-hour login report and health check

The shipped unit reads up to four hours from the same collector. It maintains the
existing 30-minute report and also writes a private `login-4h.json` beside it.
Each four-hour cohort contains attempts with a recorded login action, outcome
counts, paired duration percentiles, and the number of completed action-to-ready
pairs strictly above 30 seconds. `lastEventAt` is the latest receipt of valid
journey input. Always inspect source creation, retention coverage and capacity
drops. Recent reports can still contain incomplete source history.

For Web3Auth account requests Wallet should pass its existing anonymous UUIDv4
as the optional JSON body field `flow`, as on OTP send/verify. Each request
gets a fresh server-owned `X-Request-Id`. In private logs match the client flow
to `wallet_account_received`, then use its request ID to find
`wallet_account_result`. Retries get distinct IDs. A disconnect and HTTP status
are disjoint outcomes. On the verified path, token verification and account
resolution have separate timings. Account resolution can include user creation
and referrals. For email use `email_otp_result` and `email_otp_send_latency`;
SMTP acceptance measures the relay, not inbox delivery. Provider start to return
navigation includes user interaction. It cannot isolate time after account selection.
Check a real action, return and interactive-home observation before interpreting a
missing end as user abandonment.

Install `check_login.py` beside `summarize.py` and install the accompanying
`ddc-wallet-login-health.service` and `.timer` with the monitor unit. Reload
systemd, restart the updated monitor, verify both private snapshots, then enable
the timer. Route failed health checks through the host's existing alert receiver
and confirm it receives a test failure and recovery. The checker returns 1 on an
unavailable/stale report (>6 minutes), lost events at capacity, or a cohort
breach. Initial thresholds are 20 settled attempts, success below 90%, or 20
measured completions with P95 above 30 seconds. Success uses completed Wallet
logins, failures, timeouts and incomplete attempts in the denominator. Pending,
cancelled, redirect-only and invalid outcomes remain separately visible.
Calibrate against known-good reports from the same platform and channel. A
service override can set `--minimum`, `--success-floor`, `--p95-ms`, and
`--expected-gap-minutes` when independent traffic evidence supports a maximum
gap. A fresh but empty report alone cannot distinguish a quiet period from a
client that stopped reporting. Disable the health timer when rolling back.

## Local verification

```sh
python3 -m unittest discover -s deploy/wallet-journey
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
`ddc-journey-collector-v85` with the expected image and normal Docker log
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

## Linux delivery

`Wallet Linux checks` runs the backend suite, report tests and Docker recovery
test on a disposable GitHub runner. It packages only the two monitor scripts,
three units and a Git revision. The runner installs a baseline, exercises the
candidate with systemd and restores the baseline before publishing the package,
revision and SHA-256 checksum. The package covers the collector host only.
Release the API request-timing code through the existing API release process.

For production use a private delivery repository. Install
`private-delivery.yml` as `.github/workflows/wallet-monitor-production.yml`
there. Protect main in both repositories. Require a reviewer and main-only
deployments in its `wallet-monitor-production` environment. Restrict the
dedicated runner group of that name to the private deployment repository and
that workflow on main. Keep untrusted PR jobs on disposable hosted runners.

Enroll the collector once. Verify the running monitor and preserve its exact
known-good files and unit overrides. Adopt the matching package only after
comparing those files. Keep its trusted monitor.deb, REVISION and SHA256SUMS in
a root-owned `/var/lib/ddc-wallet-monitor-releases/<full-sha>/` directory
(mode 0700 on the store). Install reviewed copies of activate.sh and promote.sh
under root-owned /usr/local/libexec/ddc-wallet. Give the publisher read access
to upstream CI artifacts through gh. Restrict the runner's sudo grant to the
root-owned publisher and keep credentials out of runner workspaces. If the
installed monitor differs from its source revision, reconcile it before adoption.

Dispatch **promote** with the successful upstream main push run ID. The
publisher checks the workflow path, protected branch tip, revision, package and
checksum, then checks for a new private report from the expected collector. On
failure it attempts to restore the installed package. Dispatch **rollback** to
restore the prior version from the host cache. A host interruption during an
install requires checking dpkg state and the cached revision before retrying.

For agent queries, grant a separate read-only identity access to the aggregate
login-4h.json via a fixed host command (for example, a restricted SSH key with
a forced command invoking only a root-owned copy of `read_login_report.py` through `sudo -n`). Permit reading only
that report. Keep the full JSON in the private operations channel. The public
repository's Actions logs and artifacts contain only synthetic rehearsal data.
