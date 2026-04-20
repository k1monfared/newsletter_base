#!/usr/bin/env bash
# preview.sh <source-file>: render a newsletter source file to HTML and open
# it in your default browser. Use this to check how the email will look
# without actually sending it.
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: $0 <source-file.md|.html|.txt>"
  exit 1
fi

HERE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$HERE"

OUT="$(mktemp --suffix=.html)"
python3 -m newsletter preview "$1" --out "$OUT"
echo "Wrote $OUT"

if command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$OUT"
elif command -v open >/dev/null 2>&1; then
  open "$OUT"
else
  echo "Open $OUT in your browser."
fi
