#!/usr/bin/env bash
# Check the template the way a user gets it (a degit copy) against the library in this checkout:
# install, run its tests, start it and check it answers.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
pid=""
trap '[ -n "$pid" ] && kill "$pid" 2>/dev/null; rm -rf "$work"' EXIT

npm pack -w hkaimcp --pack-destination "$work" >/dev/null
cp -r "$root/template" "$work/app"
rm -rf "$work/app/node_modules" "$work/app/data"
mv "$work"/hkaimcp-*.tgz "$work/app/"
cd "$work/app"
npm pkg set dependencies.hkaimcp="file:./$(ls hkaimcp-*.tgz)"
npm install --no-audit --no-fund >/dev/null
npm test >/dev/null
echo "template tests pass against this checkout's library"

port=18899
PORT=$port PUBLIC_URL="http://localhost:$port" OWNER_PASSWORD=template-check-password DATA_DIR="$work/data" node src/main.ts >"$work/server.log" 2>&1 &
pid=$!
for _ in $(seq 1 40); do curl -sf "http://localhost:$port/healthz" >/dev/null && break; sleep 0.25; done
curl -sf "http://localhost:$port/healthz" | grep -q '"ok":true'
status="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://localhost:$port/mcp")"
[ "$status" = 401 ] || { echo "expected 401 from /mcp, got $status"; cat "$work/server.log"; exit 1; }
curl -sf "http://localhost:$port/.well-known/oauth-authorization-server" | grep -q '"code_challenge_methods_supported":\["S256"\]'
echo "template runs: healthz, 401 on /mcp, OAuth metadata"
