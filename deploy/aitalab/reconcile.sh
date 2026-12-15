#!/usr/bin/env bash
# Installed outside the checkout on the lab host. Only a protected ref can deploy.
set -euo pipefail
umask 077
root="$HOME/droneops-aitalab"
export LAB_CONFIG="$HOME/.config/droneops-aitalab"
repo=alexLe2802/DroneOps-Intelligence-
branch=aitalab-production
mkdir -p "$root/releases" "$LAB_CONFIG"
cd "$root"
exec 9>deploy.lock
flock -n 9 || exit 0
remote="https://github.com/$repo.git"
head_sha() {
  git ls-remote --exit-code "$remote" "refs/heads/$branch" | cut -f1
}
RELEASE=$(head_sha)
export RELEASE
[[ "$RELEASE" =~ ^[a-f0-9]{40}$ ]]
last=""
if [[ -f deployed ]]; then last=$(cat deployed); fi
if [[ "$last" == "$RELEASE" && ${1:-} != --refresh ]]; then exit 0; fi

# Fail closed if the branch is no longer protected. Never run an open PR on this host.
curl --fail --silent --show-error --max-time 20 "https://api.github.com/repos/$repo/rules/branches/$branch" |
  python3 -c 'import json,sys
rules=json.load(sys.stdin)
protected=any(r["type"]=="pull_request" for r in rules)
strict=any(r["type"]=="required_status_checks" and r["parameters"]["strict_required_status_checks_policy"]
    and any(c["context"]=="DroneOps required checks" and c.get("integration_id")==15368
            for c in r["parameters"]["required_status_checks"]) for r in rules)
sys.exit(0 if protected and strict else "Production PR rules missing")'

if [[ ! -d source.git ]]; then git init --bare source.git; fi
git --git-dir=source.git fetch --depth=1 --no-tags "$remote" "refs/heads/$branch"
[[ $(git --git-dir=source.git rev-parse FETCH_HEAD) == "$RELEASE" ]]
if [[ ! -d releases/$RELEASE ]]; then
  tmp=$(mktemp -d releases/build.XXXXXXXX)
  git --git-dir=source.git archive "$RELEASE" | tar -x -C "$tmp"
  mv "$tmp" "releases/$RELEASE"
fi
compose() {
  docker compose --project-name droneops-aitalab -f "$root/releases/$RELEASE/deploy/aitalab/compose.yaml" "$@"
}
for file in api.env web.env firebase.public.env; do
  [[ -s "$LAB_CONFIG/$file" ]] || { echo "Missing lab configuration: $file" >&2; exit 1; }
done
compose config -q
compose build
[[ $(head_sha) == "$RELEASE" ]] || exit 0
if ! compose up -d --no-build --wait --wait-timeout 150; then
  if [[ "$last" =~ ^[a-f0-9]{40}$ && "$last" != "$RELEASE" ]]; then
    RELEASE=$last compose up -d --no-build --wait --wait-timeout 150
  fi
  exit 1
fi
printf '%s\n' "$RELEASE" > deployed.next
mv deployed.next deployed
