#!/bin/sh
# Starts esbuild for /api/mcp/bundle under fixed limits, whatever the source: 192 MiB of memory,
# 10 s of CPU and at most 8 MiB sent back. The image runs Linux; elsewhere the limits do not work.
set -e
[ "$(uname)" = Linux ] || exec "$MCP_ESBUILD" "$@"
ulimit -d 196608
ulimit -t 10
export GOMAXPROCS=2 GOMEMLIMIT=128MiB GOTRACEBACK=none
# Outlive SIGTERM until both programs end, or nothing reaps them.
trap : TERM
"$MCP_ESBUILD" "$@" | dd bs=2048 count=4096 2>/dev/null
