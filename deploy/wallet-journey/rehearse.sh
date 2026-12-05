#!/usr/bin/env bash
# Disposable GitHub-hosted VM only. Refuse any existing installation or collector.
set -euo pipefail
baseline=${1:?baseline .deb required} candidate=${2:?candidate .deb required}
dir=$(dirname "$0")
name=ddc-journey-collector-v85
service=ddc-wallet-journey-monitor
state=/var/lib/$service
for path in "/opt/ddc/wallet-journey" "$state" "/etc/systemd/system/$service.service" \
            /etc/systemd/system/ddc-wallet-login-health.{timer,service} /etc/default/ddc-wallet-journey-monitor; do
    [[ ! -e $path && ! -L $path ]] || { echo 'rehearsal requires a clean VM' >&2; exit 1; }
done
baseline_hash=$(sha256sum < "$baseline" | cut -d' ' -f1)
candidate_hash=$(sha256sum < "$candidate" | cut -d' ' -f1)
source_id=$(docker run -d --network none --name "$name" node:22-alpine node -e '
  const {randomUUID} = require("node:crypto");
  function emit() {
    const end = Date.now();
    for (let i = 0; i < 23; i++) {
      const start = end - (i === 1 ? 31000 : 500);
      const base = {flow: randomUUID(), platform: "web", channel: "google"};
      const events = [{...base, stage: "login_action", at: start},
                      {...base, stage: i === 0 ? "login_failed" : "wallet_ready", at: end}];
      console.log(JSON.stringify({event: "wallet_journey_timing", events}));
    }
  }
  emit(); setInterval(emit, 5000);')
trap 'docker rm -f "$source_id" >/dev/null' EXIT
dpkg -i "$baseline"
systemctl daemon-reload
systemctl start "$service.service"
"$dir/activate.sh" "$candidate" "$candidate_hash" "$baseline" "$baseline_hash"
python3 -I "$dir/read_login_report.py" | python3 -c '
import json, sys
r = json.load(sys.stdin)
assert any(row["platform"] == "web" and row["outcomes"]["failed"] and row["over30s"] for row in r["rows"])
'
systemctl start ddc-wallet-login-health.service
systemctl is-active --quiet ddc-wallet-login-health.timer
"$dir/activate.sh" "$baseline" "$baseline_hash" "$candidate" "$candidate_hash"
test ! -f /etc/systemd/system/ddc-wallet-login-health.timer
systemctl stop "$service.service"
