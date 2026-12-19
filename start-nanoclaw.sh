#!/bin/bash
# start-nanoclaw.sh — Start NanoClaw with docker group active
# Needed because systemd user session may not inherit docker group from /etc/group
# set -a exports all vars so they survive through sg's new shell
set -a
source "$(dirname "$0")/.env" 2>/dev/null || true
set +a
# Resolve the release link so Node argv and import.meta.url identify the same file.
exec sg docker -c '/usr/bin/node "$(readlink -e /home/jkeyser/nanoclaw/dist/index.js)"'
