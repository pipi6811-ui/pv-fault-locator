#!/usr/bin/env bash
# 跑瀏覽器端測試。用法：
#   tests/run.sh                 跑全部
#   tests/run.sh upload-area     只跑檔名含這段字的
#
# 做三件事：
#   1. 把專案複製到一個暫存目錄當網站根目錄，並拿掉 4 支 CDN <script>
#      （測試機連不出去，留著每次載入都要等 timeout）
#   2. 起一個本機 http 伺服器——相機、IndexedDB、Service Worker 都需要
#      真正的 http:// 來源，file:// 一律不給
#   3. 用 playwright 跑 tests/test-*.mjs
#
# playwright 裝在 /opt/node-tools，而 ESM 的 import 不看 NODE_PATH，
# 所以這裡在倉庫裡做一個 node_modules 符號連結（已進 .gitignore）。
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
ROOT="$PWD"
PORT="${PORT:-8088}"
PW="${PW_MODULES:-/opt/node-tools/node_modules}"
CHROME="${CHROME_BIN:-}"

[ -e node_modules ] || ln -s "$PW" node_modules
if [ -z "$CHROME" ]; then
  CHROME="$(ls -d /opt/pw-browsers/chromium-*/chrome-linux*/chrome 2>/dev/null | head -1)"
fi
[ -x "$CHROME" ] || { echo "找不到 chromium，請設 CHROME_BIN"; exit 1; }
export CHROME_BIN="$CHROME"

# 這個埠已經有人在用的話一定要停。不停的話下面的 curl 會對「別人的伺服器」
# 檢查成功，整套測試就安靜地跑在一份舊的檔案上——測過了卻測錯對象，
# 比測試失敗難發現得多。
if curl -sf -o /dev/null "http://127.0.0.1:$PORT/" 2>/dev/null; then
  echo "埠 $PORT 已經有人在用，可能是上一次留下的伺服器。"
  echo "先 pkill -f 'http.server $PORT'，或用 PORT=xxxx tests/run.sh 換一個。"
  exit 1
fi

SITE="$(mktemp -d)"
for f in sw.js manifest.webmanifest manifest-shoot.webmanifest index.html \
         icon-192.png icon-512.png; do
  [ -f "$f" ] && cp "$f" "$SITE/$f"
done
grep -v '<script[^>]*src="https://cdn\.jsdelivr\.net' photo-checklist.html > "$SITE/photo-checklist.html"

( cd "$SITE" && exec python3 -m http.server "$PORT" ) >/dev/null 2>&1 &
SRV=$!
cleanup(){ kill "$SRV" 2>/dev/null; rm -rf "$SITE"; }
trap cleanup EXIT

for _ in $(seq 1 40); do
  curl -sf -o /dev/null "http://127.0.0.1:$PORT/photo-checklist.html" && break
  sleep 0.25
done
export TEST_URL="http://127.0.0.1:$PORT/photo-checklist.html"

tot=0; bad=0; files=0
for f in tests/test-*.mjs; do
  [ -e "$f" ] || continue
  case "$f" in *"${1:-}"*) ;; *) continue ;; esac
  files=$((files+1))
  out="$(node "$f" 2>&1)"
  line="$(printf '%s' "$out" | grep -oE '通過 [0-9]+ / 失敗 [0-9]+' | tail -1)"
  if [ -z "$line" ]; then
    echo "── $f"; printf '%s\n' "$out" | tail -20
    printf '%-28s %s\n' "$(basename "$f" .mjs)" "沒跑完（上面是輸出尾端）"
    bad=$((bad+1)); continue
  fi
  p="$(printf '%s' "$line" | sed -E 's/通過 ([0-9]+).*/\1/')"
  fl="$(printf '%s' "$line" | sed -E 's/.*失敗 ([0-9]+)/\1/')"
  tot=$((tot+p)); bad=$((bad+fl))
  [ "$fl" = "0" ] || printf '%s\n' "$out" | grep -E '^\s+FAIL' | head -12
  printf '%-28s %s\n' "$(basename "$f" .mjs)" "$line"
done

echo "────────────────────────────────"
echo "  $files 支檔案　共 $tot 項通過 / $bad 項失敗"
[ "$bad" = "0" ] || exit 1
