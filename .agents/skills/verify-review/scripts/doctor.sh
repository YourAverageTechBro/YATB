#!/usr/bin/env bash
# Read-only: is the review app at $REVIEW_URL worth driving, with the tools the editor needs?
set -u
URL="${REVIEW_URL:-http://127.0.0.1:3012}"
ok=1
check() { if eval "$2" >/dev/null 2>&1; then echo "ok   $1"; else echo "FAIL $1"; ok=0; fi; }

check "app shell at $URL" "curl -sf '$URL/' | grep -q '<div id=\"root\"'"
check "GET /api/projects returns a JSON array" "curl -sf '$URL/api/projects' | python3 -c 'import json,sys; assert isinstance(json.load(sys.stdin), list)'"
check "unknown project editor route is a 404" "[ \"\$(curl -s -o /dev/null -w '%{http_code}' '$URL/api/projects/missing-project/editor')\" = 404 ]"
check "ffmpeg and ffprobe on PATH" "command -v ffmpeg && command -v ffprobe"
check "whisper-cli on PATH" "command -v whisper-cli"
check "a whisper model is resolvable" "[ -n \"\${YATB_WHISPER_MODEL:-}\" ] || ls ~/.yatb-review/models/ggml-*.bin ~/Videos/edits/*/models/ggml-*.bin 2>/dev/null | grep -q ."
check "Google Chrome installed (Playwright's Chromium cannot decode HEVC/H.264)" "[ -d '/Applications/Google Chrome.app' ]"
check "playwright-core installed at ~/.cache/yatb-verify-review" "[ -d \"\${PLAYWRIGHT_DIR:-$HOME/.cache/yatb-verify-review}/node_modules/playwright-core\" ]"
case "${YATB_REVIEW_DB:-}" in
  ""|*/.yatb-review/review.db) echo "FAIL YATB_REVIEW_DB must point at a throwaway database"; ok=0 ;;
  *) echo "ok   YATB_REVIEW_DB=$YATB_REVIEW_DB" ;;
esac
[ "$ok" = 1 ] && echo "doctor: ready" || { echo "doctor: not ready"; exit 1; }
