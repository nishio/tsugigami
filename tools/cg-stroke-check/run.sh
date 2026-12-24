#!/bin/sh
# Mac だけ。CoreGraphics(Safari の描画)で線を描き、欠けた線を数える。
# 使い方: tools/cg-stroke-check/run.sh <strokes を持つ JSON> ...
set -e
here=$(cd "$(dirname "$0")" && pwd); tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
"$here/../../node_modules/.bin/esbuild" "$here/dump.ts" --bundle --platform=node --format=esm --outfile="$tmp/dump.mjs" --log-level=error
node "$tmp/dump.mjs" "$@" > "$tmp/cmds.txt"
swiftc -O "$here/check.swift" -o "$tmp/check"
"$tmp/check" "$tmp/cmds.txt"
