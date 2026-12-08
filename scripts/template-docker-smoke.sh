#!/usr/bin/env bash
# Check the template against the library in this checkout (not the released one) the way a user gets it:
# a degit copy, hkaimcp from a packed tarball. Runs the template's tests, builds the image, runs it and checks it answers.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
name="hkaimcp-template-smoke-$$"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

npm pack -w hkaimcp --pack-destination "$work" >/dev/null
cp -r "$root/template" "$work/app"
rm -rf "$work/app/node_modules" "$work/app/data"
mv "$work"/hkaimcp-*.tgz "$work/app/"
cd "$work/app"
npm pkg set dependencies.hkaimcp="file:./$(ls hkaimcp-*.tgz)"
npm install --no-audit --no-fund >/dev/null
npm test >/dev/null && echo "template tests pass against this checkout's library"
sed -i 's#^COPY package.json package-lock.json ./#COPY package.json package-lock.json hkaimcp-*.tgz ./#' Dockerfile

docker build -q -t "$name" . >/dev/null
docker run -d --name "$name" -p 127.0.0.1::8787 \
  -e PUBLIC_URL=http://127.0.0.1:8787 -e OWNER_PASSWORD=smoke-test-password "$name" >/dev/null
port="$(docker port "$name" 8787 | head -1 | sed 's/.*://')"
for _ in $(seq 1 40); do curl -sf "http://127.0.0.1:$port/healthz" >/dev/null && break; sleep 0.5; done

curl -sf "http://127.0.0.1:$port/healthz" | grep -q '"ok":true'
status="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$port/mcp")"
[ "$status" = 401 ] || { echo "expected 401 from /mcp, got $status"; exit 1; }
curl -sf "http://127.0.0.1:$port/.well-known/oauth-authorization-server" | grep -q '"code_challenge_methods_supported":\["S256"\]'
user="$(docker exec "$name" id -un)"
[ "$user" = node ] || { echo "container runs as $user"; exit 1; }
health="$(for _ in $(seq 1 30); do s=$(docker inspect -f '{{.State.Health.Status}}' "$name"); [ "$s" = healthy ] && break; sleep 1; done; echo "$s")"
echo "template image OK: healthz, 401 on /mcp, OAuth metadata, runs as $user, healthcheck $health"
