#!/bin/sh
# Starts esbuild for /api/mcp/bundle under fixed limits, whatever the source: 192 MiB of memory,
# 10 s of CPU and 8 MiB sent back. The image runs Linux; elsewhere the limits do not work.
set -e
[ "$(uname)" = Linux ] || exec "$MCP_ESBUILD" "$@"
ulimit -d 196608
ulimit -t 10
export GOMAXPROCS=2 GOTRACEBACK=none
"$MCP_ESBUILD" "$@" | dd bs=2048 count=4096 2>/dev/null
