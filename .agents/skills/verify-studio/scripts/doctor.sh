#!/usr/bin/env bash
set -euo pipefail

studio_url="${STUDIO_URL:-http://localhost:3001}"
scratch_dir="$(mktemp -d)"
trap 'rm -rf "$scratch_dir"' EXIT

root_status="$(curl -sS -o "$scratch_dir/root" -w '%{http_code}' "$studio_url/")"
test "$root_status" = "200"
rg -q 'Welcome back' "$scratch_dir/root"

verified_status="$(curl -sS -o "$scratch_dir/verified" -w '%{http_code}' "$studio_url/?verified=1")"
test "$verified_status" = "200"
rg -q 'Email verified, please sign in.' "$scratch_dir/verified"

curl -sS -o "$scratch_dir/verification-error" "$studio_url/?verified=1&error=TOKEN_EXPIRED"
if rg -q 'Email verified, please sign in.' "$scratch_dir/verification-error"; then
  exit 1
fi

curl -sS -D "$scratch_dir/videos.headers" -o /dev/null "$studio_url/videos"
rg -qi '^location: /\r?$' "$scratch_dir/videos.headers"

curl -sS -D "$scratch_dir/posts.headers" -o /dev/null "$studio_url/posts"
rg -qi '^location: /\r?$' "$scratch_dir/posts.headers"

curl -sS -D "$scratch_dir/missing.headers" -o "$scratch_dir/missing" "$studio_url/not-a-route"
rg -q '^HTTP/1.1 404' "$scratch_dir/missing.headers"
if rg -q 'No videos yet' "$scratch_dir/missing"; then
  exit 1
fi

curl -sS -D "$scratch_dir/media.headers" -o /dev/null \
  "$studio_url/api/videos/1b0e913b-645c-4306-a71d-78115390b46d/media/28a2b4a2-1ee2-44d8-8e3a-0c2dbd5b2d27"
rg -q '^HTTP/1.1 401' "$scratch_dir/media.headers"
rg -qi '^cache-control: private, no-store, max-age=0\r?$' "$scratch_dir/media.headers"

curl -sS -D "$scratch_dir/post-media.headers" -o /dev/null \
  "$studio_url/api/posts/1b0e913b-645c-4306-a71d-78115390b46d/media/28a2b4a2-1ee2-44d8-8e3a-0c2dbd5b2d27"
rg -q '^HTTP/1.1 401' "$scratch_dir/post-media.headers"
rg -qi '^cache-control: private, no-store, max-age=0\r?$' "$scratch_dir/post-media.headers"

mcp_status="$(curl -sS -D "$scratch_dir/mcp.headers" -o /dev/null -w '%{http_code}' -X POST "$studio_url/mcp" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"doctor","version":"0"}}}')"
test "$mcp_status" = "401"
rg -qi '^www-authenticate:.*resource_metadata' "$scratch_dir/mcp.headers"
yst_status="$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$studio_url/mcp" \
  -H 'authorization: Bearer yst_abababababababababababababababababababababababababababababababab' \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  --data '{}')"
test "$yst_status" = "401"

echo "Studio doctor passed at $studio_url"
