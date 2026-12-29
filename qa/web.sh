#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
session=${1:-$(ls -td "$here"/session.* | head -1)}
export TEAMHUB_BASE_URL="$(cat "$session/origin")"
export PORT=${QA_WEB_PORT:-32082}
pnpm --filter @linger/web exec vite --host 127.0.0.1 --strictPort
