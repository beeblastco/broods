#!/bin/sh
# Starts esbuild for /api/mcp/bundle under fixed limits, whatever the source: 192 MiB of memory,
# 3 s of CPU and at most 8 MiB sent back. The image runs Linux; elsewhere the limits do not work.
set -e
[ "$(uname)" = Linux ] || exec "$MCP_ESBUILD" "$@"
ulimit -d 196608
# Half a CPU spends this before the route gives up at 10 s, so two builds rarely overlap.
ulimit -t 3
export GOMAXPROCS=1 GOMEMLIMIT=128MiB GOTRACEBACK=none
# Outlive SIGTERM until both programs end, or nothing reaps them.
trap : TERM
"$MCP_ESBUILD" "$@" | dd bs=2048 count=4096 2>/dev/null
