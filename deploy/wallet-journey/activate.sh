#!/usr/bin/env bash
# Execute on the enrolled collector from a trusted release job.
# Inputs are local artifacts and digests from their approved CI receipts.
set -euo pipefail
[[ $# == 4 ]] || { echo 'expected next.deb sha256 previous.deb sha256' >&2; exit 2; }
next=$1 previous=$3
pkg=ddc-wallet-journey-monitor
app=/opt/ddc/wallet-journey
units=/etc/systemd/system
reports=/var/lib/ddc-wallet-journey-monitor
timer=ddc-wallet-login-health.timer
collector=ddc-journey-collector-v85

verify_package() {
    [[ $2 =~ ^[a-f0-9]{64}$ && -f $1 ]] || return 1
    [[ $(sha256sum < "$1" | cut -d' ' -f1) == "$2" ]] || return 1
    [[ $(dpkg-deb -f "$1" Package) == "$pkg" ]]
}

# Lock across deployment, verification and recovery.
exec 9>/run/lock/ddc-wallet-journey-release.lock
flock -n 9
verify_package "$next" "$2"
verify_package "$previous" "$4"
installed=$(dpkg-query -W -f='${Status} ${Version}' "$pkg")
previous_version=$(dpkg-deb -f "$previous" Version)
[[ $installed == "install ok installed $previous_version" ]]
[[ $(cat "$app/REVISION") == "${previous_version##*+git}" ]]
package_drift=$(dpkg --verify "$pkg")
[[ -z $package_drift ]]
source_id=$(docker inspect --format '{{if .State.Running}}{{.Id}}{{end}}' "$collector")
[[ $source_id =~ ^[a-f0-9]{64}$ ]]
systemctl is-active --quiet "$pkg.service"

activate() {
    local file=$1 version stamp
    version=$(dpkg-deb -f "$file" Version) || return 1
    stamp=$(date +%s%3N) || return 1
    if [[ -f "$units/$timer" ]]; then
        systemctl disable --now "$timer" || return 1
        systemctl stop ddc-wallet-login-health.service || return 1
    fi
    dpkg -i "$file" || return 1
    [[ $(cat "$app/REVISION") == "${version##*+git}" ]] || return 1
    systemctl daemon-reload || return 1
    systemctl restart "$pkg.service" || return 1
    local report="$reports/latest.json"
    if [[ -f "$units/$timer" ]]; then report="$reports/login-4h.json"; fi
    # On the same collector a monitor may wait for its normal five-minute trigger.
    python3 - "$report" "$stamp" "$source_id" <<'PY' || return 1
import datetime, json, os, stat, sys, time
path, start, source = sys.argv[1:]
deadline = time.monotonic() + 390
while time.monotonic() < deadline:
    try:
        with open(path) as fp:
            mode = stat.S_IMODE(os.fstat(fp.fileno()).st_mode)
            row = json.load(fp)
        when = datetime.datetime.fromisoformat(row['asOf']).timestamp() * 1000
        if when >= int(start) and row['source']['containerId'] == source and mode == 0o600:
            break
    except (OSError, ValueError, TypeError, KeyError):
        pass
    time.sleep(2)
else:
    sys.exit('fresh private snapshot from the expected collector was not observed')
PY
    systemctl is-active --quiet "$pkg.service" || return 1
    if [[ -f "$units/$timer" ]]; then systemctl enable --now "$timer" || return 1; fi
    echo "Active monitor revision $(cat "$app/REVISION")"
}

if ! activate "$next"; then
    echo 'Activation failed. Restoring the previously installed monitor.' >&2
    activate "$previous" || { echo 'Monitor recovery requires operator attention.' >&2; exit 2; }
    exit 1
fi
