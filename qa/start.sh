#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cd "$(git rev-parse --show-toplevel)/apps/teamhub"
export QA_WEB_PORT=${QA_WEB_PORT:-32082}
export QA_PAIR_ADDRESS=${QA_PAIR_ADDRESS:-127.0.0.1:0}
export QA_SESSION="$(mktemp -d "$here/session.XXXXXX")"
echo "Session directory $QA_SESSION"
node -e 'const fs=require("node:fs"); fs.writeFileSync(process.env.QA_SESSION+"/overlay.json",JSON.stringify({Replace:{[process.cwd()+"/tests/integration/interactive_switch_test.go"]:process.argv[1]}}))' "$here/session_test.go"
unset TEST_DATABASE_URL
TEAMHUB_TEST_DATABASE=isolated ./scripts/with-test-database.sh go test -overlay="$QA_SESSION/overlay.json" ./tests/integration -count=1 -timeout=45m -v -run '^TestInteractiveModelSwitch$'
