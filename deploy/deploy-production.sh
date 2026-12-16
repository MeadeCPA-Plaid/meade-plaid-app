#!/usr/bin/env bash
set -euo pipefail

if (( EUID == 0 )); then
    echo 'Run as the checkout owner. Only the final installation uses sudo.' >&2
    exit 1
fi
repo=$(cd "$(dirname "$0")/.." && pwd)
if [[ $(git -C "$repo" symbolic-ref --quiet --short HEAD) != main ]]; then
    echo 'Production deployment requires a checkout on the main branch.' >&2
    exit 1
fi
status=$(git -C "$repo" status --porcelain --untracked-files=all --ignore-submodules=none)
if [[ -n "$status" ]]; then
    echo 'Production deployment requires a clean working tree, including untracked files.' >&2
    exit 1
fi

stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT

(cd "$repo/api" && npm ci && npm run build)
(cd "$repo/frontend" && npm ci && npm run build)

mkdir -p "$stage/api" "$stage/frontend"
cp "$repo"/api/package{,-lock}.json "$stage/api/"
(cd "$stage/api" && npm ci --omit=dev)
cp -a "$repo/api/dist" "$stage/api/"
ln -s dist/server.js "$stage/api/server.js"
for manifest in "$repo"/api/*/function.json; do
    dir=$(basename "$(dirname "$manifest")")
    install -Dm644 "$manifest" "$stage/api/$dir/function.json"
done
cp -a "$repo/frontend/build" "$stage/frontend/"

# Install a complete release before switching the service. Keep the previous app for rollback.
sudo flock /opt/meade-production/deploy.lock bash -se -- "$stage" "$repo/deploy/meade-production.service" <<'INSTALL'
set -euo pipefail
cd /opt/meade-production
release=$(mktemp -d release.XXXXXXXX)
cp -a "$1/." "$release/"
chown -hR root:meade-production "$release"
chmod -R u=rwX,g=rX,o= "$release"
unit=/etc/systemd/system/meade-production.service
if [[ -f "$unit" ]]; then
    cp -p "$unit" "$release/previous.service"
    chmod 640 "$release/previous.service"
    chgrp meade-production "$release/previous.service"
fi

install -m 644 "$2" "$unit"
systemctl daemon-reload
ln -s "$release" "$release.next"
if [[ -L app ]]; then
    cp -P app "$release.previous"
elif [[ -e app ]]; then
    mv -T app "$release.previous"
fi
mv -Tf "$release.next" app
echo "Activating $release (rollback reference)"
systemctl disable --now meade-production-placeholder.service || true
systemctl enable meade-production.service
systemctl restart meade-production
INSTALL
