#!/bin/sh
# 由三份 SVG 生成 16/32/48/128 PNG（需要 rsvg-convert：brew install librsvg）
set -e
cd "$(dirname "$0")"
for state in normal listed muted; do
  for size in 16 32 48 128; do
    rsvg-convert -w "$size" -h "$size" "$state.svg" -o "$state-$size.png"
  done
done
