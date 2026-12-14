#!/bin/zsh -f
set -eu
umask 077
cd "${0:A:h}"
echo '正在核对媒体指纹 0.7.8 和正式库只读快照…'
if ! /usr/bin/shasum -a 256 --status -c .run/FILES.sha256; then
  echo '专用包不完整或快照已变化，请勿登录。'
  exit 1
fi
exec /opt/homebrew/bin/node .run/start.cjs "${1:-}"
