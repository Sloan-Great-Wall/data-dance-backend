#!/usr/bin/env bash
# Build a deterministic monitor package from committed, allow-listed files.
set -euo pipefail
umask 022
revision=$(git rev-parse --verify "${1:?Git revision required}^{commit}")
output=${2:?output .deb required}
SOURCE_DATE_EPOCH=$(git show -s --format=%ct "$revision")
export SOURCE_DATE_EPOCH
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
app="$root/opt/ddc/wallet-journey"
units="$root/etc/systemd/system"
mkdir -p "$app" "$units" "$root/DEBIAN"
chmod 0755 "$root"
copy_blob() {
    git show "$revision:deploy/wallet-journey/$1" > "$2/$1"
    chmod 0644 "$2/$1"
}
copy_blob summarize.py "$app"
copy_blob ddc-wallet-journey-monitor.service "$units"
if git cat-file -e "$revision:deploy/wallet-journey/check_login.py" 2>/dev/null; then
    copy_blob check_login.py "$app"
    copy_blob ddc-wallet-login-health.service "$units"
    copy_blob ddc-wallet-login-health.timer "$units"
fi
echo "$revision" > "$app/REVISION"
cat > "$root/DEBIAN/control" <<CONTROL
Package: ddc-wallet-journey-monitor
Version: 1.${SOURCE_DATE_EPOCH}+git${revision}
Architecture: all
Maintainer: DataDanceChain
Description: Wallet login aggregate reports and host health checks
CONTROL
chmod 0644 "$app/REVISION" "$root/DEBIAN/control"
(cd "$root" && find opt etc -type f -print0 | LC_ALL=C sort -z | xargs -0 md5sum > DEBIAN/md5sums)
dpkg-deb --root-owner-group -Zxz --build "$root" "$output"
