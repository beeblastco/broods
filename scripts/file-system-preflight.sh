#!/usr/bin/env bash
# Stops a Convex push whose code could not open the target's workspaces. Run it in packages/convex
# with the deploy's CONVEX_* variables; it names what is missing and prints no value.
set -euo pipefail

workspaces=$(bunx convex data workspaceConfigs --limit 1 --format jsonl)
[[ -n "$workspaces" ]] || exit 0

required=(FILE_SYSTEM_URL FILE_SYSTEM_ADMIN_SECRET)
# The first push of the file system finds the files of before it, which only this setting names.
# A deployed function refuses these arguments and does not run; self-hosted has no function-spec.
probe=$(bunx convex run workspace/legacyImport:status '{"probe":true}' 2>&1 || true)
[[ "$probe" == *ArgumentValidationError* ]] || required+=(LEGACY_WORKSPACE_BUCKET)

missing=()
for name in "${required[@]}"; do
  value=$(bunx convex env get "$name")
  [[ -n "$value" ]] || missing+=("$name")
done
if ((${#missing[@]} > 0)); then
  echo "This backend has workspaces and lacks ${missing[*]}: see Cutover import in storage.md" >&2
  exit 1
fi
