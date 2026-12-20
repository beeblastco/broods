#!/bin/bash
# Stop hook, cloud sessions only: Claude may finish once `bun run check:changed` passes,
# three tries at most. Hooks run outside the sandbox, so local sessions skip it.
# Exit 0 lets Claude stop, exit 2 sends stderr back to it. State is per session.
[ "$CLAUDE_CODE_REMOTE" = "true" ] || exit 0
input=$(cat)
session=$(printf '%s' "$input" | jq -r '.session_id // "unknown"')
cd "$CLAUDE_PROJECT_DIR" || exit 2

state="${TMPDIR:-/tmp}/broods-stop-check/$session"
mkdir -p "$state"
base=$(git merge-base HEAD origin/dev 2>/dev/null || echo HEAD)
fingerprint=$({
  git diff "$base"
  git ls-files --others --exclude-standard -z | xargs -0 shasum 2>/dev/null
} | shasum | cut -c1-40)

# Skip when nothing changed since the last pass, or since giving up on this same state.
for mark in passed gaveup; do
  [ "$(cat "$state/$mark" 2>/dev/null)" = "$fingerprint" ] && exit 0
done
if { [ -d node_modules ] || bun install --frozen-lockfile; } >"$state/log" 2>&1 </dev/null &&
  bun run check:changed >>"$state/log" 2>&1 </dev/null; then
  echo "$fingerprint" >"$state/passed"
  rm -f "$state/tries"
  exit 0
fi

echo try >>"$state/tries"
if [ "$(wc -l <"$state/tries")" -gt 3 ]; then
  rm -f "$state/tries"
  echo "$fingerprint" >"$state/gaveup"
  echo '{"systemMessage": "check:changed still fails after three tries; stopping anyway."}'
  exit 0
fi
echo "bun run check:changed failed:" >&2
tail -n 80 "$state/log" | tail -c 8000 >&2
echo "Fix what your change broke. If a failure is not yours or a check is wrong, say so instead of working around it." >&2
echo "Checks failed"
exit 2
