#!/usr/bin/env bash
# Build outside the stateful checkout. Keep its groups, sessions, auth and DB in place.
set -euo pipefail
export XDG_RUNTIME_DIR
XDG_RUNTIME_DIR="/run/user/$(id -u)"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
export HUSKY=0
unset GITHUB_WEBHOOK_SECRET DEPLOY_API_KEY TELEGRAM_BOT_TOKEN GITHUB_TOKEN
root="$HOME/releases/nanoclaw"
live="$HOME/nanoclaw"
sha=${BEELINK_DEPLOY_IMMUTABLE_REVISION:?expected immutable main revision}
[[ "$PWD" == "$root/$sha" && "$(git rev-parse HEAD)" == "$sha" ]]
exec 9>"$root/.deploy.lock"
flock -w 300 9
[[ "$(git rev-parse origin/main)" == "$sha" ]]
if [[ $(readlink "$root/current" || true) == "$PWD" ]]; then
    SKILL_SERVER_PORT=3101 npm run smoke:health
    exit 0
fi
npm ci --include=dev --no-audit --no-fund
npm --prefix container/agent-runner ci --include=dev --no-audit --no-fund
npm run build:core
npm run build:agent-runner
npm run smoke:runtime
npm prune --omit=dev --no-audit --no-fund
npm --prefix container/agent-runner prune --omit=dev --no-audit --no-fund
cd "$live"
[[ $(git branch --show-current) == main && "$(git rev-parse origin/main)" == "$sha" ]]
git diff --quiet && git diff --cached --quiet || exit 1
git merge-base --is-ancestor HEAD "$sha"
# Never force a restart through an active agent session.
for _ in {1..60}; do
    sessions=$(tmux list-sessions -F '#{session_name}' 2>/dev/null || true)
    if ! grep -q '^nanoclaw-' <<< "$sessions"; then break; fi
    sleep 5
done
if grep -q '^nanoclaw-' <<< "$sessions"; then
    echo 'Active sessions remain. Retry when idle.' >&2
    exit 1
fi
[[ "$(git rev-parse origin/main)" == "$sha" ]]
umask 077
backup=$(mktemp -d "$HOME/.local/state/nanoclaw-release.XXXXXXXX")
python3 - "$backup/messages.db" <<'PY'
import sqlite3,sys
with sqlite3.connect('file:store/messages.db?mode=ro',uri=True) as src, sqlite3.connect(sys.argv[1]) as dst:
    src.backup(dst)
    if dst.execute('pragma quick_check').fetchone()!=('ok',): raise SystemExit('bad database snapshot')
PY
old=$(git rev-parse HEAD)
printf '%s\n' "$old" > "$backup/revision"
git merge --ff-only "$sha"
changed=()
# shellcheck disable=SC2317 # EXIT trap
restore() {
    trap - EXIT INT TERM HUP
    echo "Restoring NanoClaw artifacts from $backup" >&2
    for f in "${changed[@]}"; do
        if [[ -L "$f" ]]; then unlink "$f"; fi
        mv -T "$backup/$f" "$f"
    done
    systemctl --user restart nanoclaw
    exit 1
}
trap restore EXIT
trap 'exit 1' INT TERM HUP
mkdir -p "$backup/container/agent-runner"
for f in dist node_modules container/agent-runner/dist container/agent-runner/node_modules; do
    [[ -d "$root/$sha/$f" ]]
    mv -T "$f" "$backup/$f"
    changed+=("$f")
    ln -s "$root/$sha/$f" "$f"
done
systemctl --user restart nanoclaw
SKILL_SERVER_PORT=3101 npm run smoke:health
ln -s "$root/$sha" "$root/.next.$$"
mv -Tf "$root/.next.$$" "$root/current"
trap - EXIT INT TERM HUP
echo "Verified NanoClaw $sha"
