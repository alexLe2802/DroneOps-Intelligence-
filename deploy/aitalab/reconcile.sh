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
export COMPOSE_PROFILES=""
if [[ -s "$LAB_CONFIG/api.env" ]]; then
  export COMPOSE_PROFILES=standby
elif [[ -f standby-active ]]; then
  echo "Missing existing standby configuration" >&2
  exit 1
fi
last=""
if [[ -f deployed ]]; then last=$(cat deployed); fi
if [[ "$last" == "$RELEASE" && ${1:-} != --refresh ]]; then
  if [[ -z "$COMPOSE_PROFILES" || -f standby-active ]]; then exit 0; fi
fi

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
for file in web.env firebase.public.env; do
  [[ -s "$LAB_CONFIG/$file" ]] || { echo "Missing lab configuration: $file" >&2; exit 1; }
done
compose config -q
# Build the cold spare even before private server settings are provisioned.
docker build -t "droneops-lab-api:$RELEASE" "$root/releases/$RELEASE"
compose build web sitl
[[ $(head_sha) == "$RELEASE" ]] || exit 0
start_release() {
  compose up -d --no-build --wait --wait-timeout 150 || return 1
  if [[ "$COMPOSE_PROFILES" == standby ]]; then
    for _ in {1..30}; do
      if compose exec -T web node -e '
        fetch("http://api:8080/health",{signal:AbortSignal.timeout(2500)})
          .then(r=>r.json()).then(s=>process.exit(s.status==="ok" && s.monitoringEnabled===false &&
            s.commit===process.argv[1] ? 0 : 1)).catch(()=>process.exit(1))' "$RELEASE"; then
        touch standby-active
        return 0
      fi
      sleep 2
    done
    return 1
  fi
  echo "Web and SITL deployed. API image built, waiting for private API settings."
}
if ! start_release; then
  if [[ "$last" =~ ^[a-f0-9]{40}$ && "$last" != "$RELEASE" ]]; then
    RELEASE=$last compose up -d --no-build --wait --wait-timeout 150
  fi
  exit 1
fi
printf '%s\n' "$RELEASE" > deployed.next
mv deployed.next deployed
