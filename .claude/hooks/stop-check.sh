#!/bin/bash
# Stop hook: Claude may finish only once `bun run check:changed` passes, three tries at most.
# Exit 0 lets Claude stop, exit 2 sends stderr back to it. State is per session.
input=$(cat)
session=$(printf '%s' "$input" | jq -r '.session_id // "unknown"')
cd "$CLAUDE_PROJECT_DIR" || exit 2

state="${TMPDIR:-/tmp}/broods-stop-check/$session"
mkdir -p "$state"
base=$(git merge-base HEAD origin/dev 2>/dev/null || echo HEAD)
fingerprint=$({ git diff "$base"; git ls-files --others --exclude-standard; } | shasum | cut -c1-40)

if [ "$(cat "$state/passed" 2>/dev/null)" = "$fingerprint" ]; then
  exit 0
fi
if { [ -d node_modules ] || bun install --frozen-lockfile; } >"$state/log" 2>&1 </dev/null &&
  bun run check:changed >>"$state/log" 2>&1 </dev/null; then
  echo "$fingerprint" >"$state/passed"
  rm -f "$state/tries"
  exit 0
fi

echo try >>"$state/tries"
if [ "$(wc -l <"$state/tries")" -gt 3 ]; then
  rm -f "$state/tries"
  echo '{"systemMessage": "check:changed still fails after three tries; stopping anyway."}'
  exit 0
fi
echo "bun run check:changed failed:" >&2
tail -n 80 "$state/log" | tail -c 8000 >&2
echo "Fix what your change broke. If a failure is not yours or a check is wrong, say so instead of working around it." >&2
echo "Checks failed"
exit 2
