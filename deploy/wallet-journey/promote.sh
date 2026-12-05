#!/usr/bin/env bash
# Installed by the host owner. Run only from the protected private delivery workflow.
set -euo pipefail
umask 077
repo=DataDanceChain/data-dance-backend
store=/var/lib/ddc-wallet-monitor-releases
activator=/usr/local/libexec/ddc-wallet/activate.sh
cd "$store"
exec 8>promotion.lock
flock -n 8
current=$(cat /opt/ddc/wallet-journey/REVISION)
[[ $current =~ ^[0-9a-f]{40}$ ]]
check_cached() {
    local sha=$1
    (cd "$sha" && sha256sum --status -c SHA256SUMS && [[ $(cat REVISION) == "$sha" ]])
}
check_cached "$current"
if [[ $# == 1 && $1 == rollback ]]; then
    target=$(cat previous)
    [[ $target =~ ^[0-9a-f]{40}$ ]]
elif [[ $# == 2 && $1 == promote && $2 =~ ^[1-9][0-9]{0,19}$ ]]; then
    run=$2
    target=$(gh api "repos/$repo/actions/runs/$run" --jq '
      select(.event=="push" and .status=="completed" and .conclusion=="success"
        and .head_branch=="main" and .head_repository.full_name=="DataDanceChain/data-dance-backend"
        and .path==".github/workflows/wallet-linux.yml") | .head_sha')
    [[ $target =~ ^[0-9a-f]{40}$ ]]
    tip=$(gh api "repos/$repo/branches/main" --jq 'select(.protected == true) | .commit.sha')
    [[ $target == "$tip" ]]
    if [[ ! -d $target ]]; then
        temp=$(mktemp -d "$store/.download.XXXXXXXX")
        trap 'rm -rf "$temp"' EXIT
        gh run download "$run" --repo "$repo" --name "wallet-monitor-$target" --dir "$temp"
        [[ $(cat "$temp/REVISION") == "$target" ]]
        [[ $(cat "$temp/SHA256SUMS") =~ ^[0-9a-f]{64}[[:space:]]{2}monitor\.deb$ ]]
        (cd "$temp" && sha256sum --status -c SHA256SUMS)
        version=$(dpkg-deb -f "$temp/monitor.deb" Version)
        [[ ${version##*+git} == "$target" ]]
        mv -T "$temp" "$target"
    fi
else
    echo 'expected promote RUN_ID or rollback' >&2; exit 2
fi
check_cached "$target"
if [[ $current == "$target" ]]; then echo "Already running $target"; exit 0; fi
# Persist the last verified version before changing files; retries are serialized.
if [[ $1 == promote ]]; then
    echo "$current" > previous.new
    mv -T previous.new previous
fi
"$activator" "$target/monitor.deb" "$(cut -d' ' -f1 "$target/SHA256SUMS")" \
    "$current/monitor.deb" "$(cut -d' ' -f1 "$current/SHA256SUMS")"
