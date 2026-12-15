#!/usr/bin/env bash
set -euo pipefail

(cd release && shasum -a 256 -c SHA256SUMS)
tmp=$(mktemp -d)
container=
image=
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null; fi
  if [[ -n "$image" ]]; then docker image rm "$image" >/dev/null; fi
  rm -rf "$tmp"
}
trap cleanup EXIT

# Test a global install away from the source tree and its devDependencies.
version=$(node -p "require('./package.json').version")
npm install --global --prefix "$tmp" --omit=dev --no-audit --no-fund "$PWD"/release/*.tgz
(
  cd "$tmp"
  test "$(bin/agent-hub --version)" = "$version"
  bin/agent-hub init wss://127.0.0.1:8765/ws --self-signed
  test -s vault-v2/web.key
  node -p "require('./vault-v2/server.secret.json').tls.cert" > cert.pem
  cd lib/node_modules/@jellyfish-p/agent-hub
  test -s dist/apps/runner/index.js
  node -e "require('sharp'); require('node-pty'); import('./dist/apps/mcp/index.js')"
)

# Exercise the image with an ephemeral profile, read-only root and separate storage.
mkdir "$tmp/data"
image="agent-hub-smoke:$(basename "$tmp" | tr '[:upper:]' '[:lower:]')"
docker build -t "$image" .
container=$(docker run -d --read-only --user "$(id -u):$(id -g)" \
  -p 127.0.0.1::8765 -v "$tmp/vault-v2/server.secret.json:/config/server.secret.json:ro" \
  -v "$tmp/data:/data" "$image" --bind 0.0.0.0)
endpoint=$(docker port "$container" 8765/tcp)
curl -fsS --retry 3 --retry-connrefused --cacert "$tmp/cert.pem" \
  "https://$endpoint/devices/mac-a/files" -o "$tmp/index.html" || { docker logs "$container"; exit 1; }
cmp apps/web/dist/index.html "$tmp/index.html"
