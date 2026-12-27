#!/usr/bin/env bash
# Walks a person through setting up the dashboard e2e probe account and its CI secrets.

set -euo pipefail

if [[ -t 1 ]] && command -v tput >/dev/null 2>&1 && [[ "$(tput colors 2>/dev/null || echo 0)" -ge 8 ]]; then
  BOLD=$(tput bold); DIM=$(tput dim); RESET=$(tput sgr0)
  BLUE=$(tput setaf 4); GREEN=$(tput setaf 2); YELLOW=$(tput setaf 3); RED=$(tput setaf 1)
else
  BOLD=""; DIM=""; RESET=""; BLUE=""; GREEN=""; YELLOW=""; RED=""
fi

_STAGE_INDEX=0
WRITTEN_ENV=()    # KEYs written to ENV_FILE this run
WRITTEN_SECRET=() # secret NAMEs set this run
SKIPPED=()        # things we couldn't do (e.g. gh missing)

# _clear: wipe the terminal so only the current step is on screen. No-op when
# output isn't a terminal, so piped logs stay readable.
_clear() {
  [[ -t 1 ]] || return 0
  if command -v tput >/dev/null 2>&1; then tput clear; else printf '\033[2J\033[3J\033[H'; fi
}

# banner "Title": the opening frame, saying what this wizard does.
banner() {
  _clear
  printf '\n%s%s  %s%s\n' "$BOLD" "$BLUE" "$1" "$RESET"
  printf '%s  %s stages%s\n\n' "$DIM" "$TOTAL_STAGES" "$RESET"
  printf '%s  You drive the browser; this wizard tells you exactly what to do and\n' "$DIM"
  printf '  captures the values you copy back. Stop any time with Ctrl-C and re-run\n'
  printf '  later. It remembers values already saved.%s\n' "$RESET"
  pause "Ready to start?"
}

# stage "Name": clear the screen, then announce a stage and show progress.
# Clearing keeps only the current step on screen.
stage() {
  _clear
  _STAGE_INDEX=$((_STAGE_INDEX + 1))
  printf '\n%s%s▸ Stage %s/%s · %s%s\n' \
    "$BOLD" "$BLUE" "$_STAGE_INDEX" "$TOTAL_STAGES" "$1" "$RESET"
}

say()  { printf '  %s\n' "$1"; }
step() { printf '  %s•%s %s\n' "$BLUE" "$RESET" "$1"; }
note() { printf '  %s%s%s\n' "$DIM" "$1" "$RESET"; }
warn() { printf '  %s⚠ %s%s\n' "$YELLOW" "$1" "$RESET"; }

# open_url URL: open in the human's browser, cross-platform incl. WSL.
open_url() {
  local url="$1"
  printf '  %s↗ opening%s %s\n' "$GREEN" "$RESET" "$url"
  { if   command -v wslview     >/dev/null 2>&1; then wslview "$url"
    elif command -v explorer.exe >/dev/null 2>&1; then explorer.exe "$url"
    elif command -v xdg-open    >/dev/null 2>&1; then xdg-open "$url"
    elif command -v open        >/dev/null 2>&1; then open "$url"
    else warn "couldn't open a browser, visit it manually: $url"; fi
  } >/dev/null 2>&1 || warn "couldn't open a browser, visit it manually: $url"
}

# pause "msg": wait for the human to confirm they've done the manual part.
pause() {
  printf '  %s%s%s ' "$DIM" "${1:-Press Enter to continue}" "$RESET"
  read -r _ || true
}

# confirm "question": y/N gate; returns success on yes.
confirm() {
  local reply=""
  printf '  %s? %s [y/N] ' "$YELLOW" "$1"
  read -r reply || true
  [[ "$reply" =~ ^[Yy] ]]
}

# _existing KEY: current value of KEY in ENV_FILE, if any, without the
# double quotes write_env puts around it.
_existing() {
  [[ -f "$ENV_FILE" ]] || return 1
  local line; line=$(grep -E "^${1}=" "$ENV_FILE" | tail -n1) || return 1
  line="${line#*=}"
  if [[ ${#line} -ge 2 && $line == \"*\" ]]; then
    line="${line:1:${#line}-2}"
  fi
  printf '%s' "$line"
}

# _prompt "Prompt" CURRENT: print the prompt, noting when Enter keeps CURRENT.
_prompt() {
  if [[ -n "$2" ]]; then
    printf '  %s%s%s %s[Enter keeps current]%s ' "$BOLD" "$1" "$RESET" "$DIM" "$RESET"
  else
    printf '  %s%s%s ' "$BOLD" "$1" "$RESET"
  fi
}

# ask KEY "Prompt": read a value into $KEY. Offers the existing .env value as
# a default on re-runs (Enter keeps it). Visible input (non-secret).
ask() {
  local key="$1" prompt="$2" current input
  current=$(_existing "$key" || true)
  _prompt "$prompt" "$current"
  read -r input || true
  [[ -z "$input" && -n "$current" ]] && input="$current"
  printf -v "$key" '%s' "$input"
}

# ask_secret KEY "Prompt": like ask, but input is hidden. Re-prompts on a
# value with `"` or `\`: write_env quotes the value, and Node expands both
# inside the quotes when it loads ENV_FILE.
ask_secret() {
  local key="$1" prompt="$2" current input
  current=$(_existing "$key" || true)
  while :; do
    _prompt "$prompt" "$current"
    IFS= read -rs input || true
    printf '\n'
    [[ -z "$input" && -n "$current" ]] && input="$current"
    [[ "$input" == *[\"\\]* ]] || break
    warn 'a value with " or \ cannot be stored in the env file; pick one without'
  done
  printf -v "$key" '%s' "$input"
}

# write_env KEY VALUE: upsert KEY="VALUE" into ENV_FILE (creates it; replaces
# any existing line). Idempotent. Quoted because Node's loadEnvFile cuts an
# unquoted value at `#` and trims its spaces, which breaks a password with
# either.
write_env() {
  local key="$1" value="$2" tmp
  touch "$ENV_FILE"
  tmp=$(mktemp)
  grep -vE "^${key}=" "$ENV_FILE" > "$tmp" || true
  printf '%s="%s"\n' "$key" "$value" >> "$tmp"
  mv "$tmp" "$ENV_FILE"
  WRITTEN_ENV+=("$key")
  printf '  %s✓ wrote%s %s → %s\n' "$GREEN" "$RESET" "$key" "$ENV_FILE"
}

# finish: clear, then a closing summary of everything configured.
finish() {
  _clear
  printf '\n%s%s  ✓ Setup complete%s\n' "$BOLD" "$GREEN" "$RESET"
  (( ${#WRITTEN_ENV[@]} ))    && note "wrote ${#WRITTEN_ENV[@]} value(s) to $ENV_FILE: ${WRITTEN_ENV[*]}"
  (( ${#WRITTEN_SECRET[@]} )) && note "set ${#WRITTEN_SECRET[@]} GitHub secret(s): ${WRITTEN_SECRET[*]}"
  if (( ${#SKIPPED[@]} )); then
    printf '\n'; warn "still to do by hand:"
    for s in "${SKIPPED[@]}"; do note "  - $s"; done
  fi
  printf '\n'
}

# ──────────────────────────────────────────────────────────────────────────
# STAGES: the dashboard e2e probe account, the local env, and the GitHub
# environments .github/workflows/e2e-dashboard.yaml reads. Re-runnable.
# ──────────────────────────────────────────────────────────────────────────

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$REPO_ROOT/apps/dashboard/.env.local"
DEV_DASHBOARD="https://dashboard.dev.broods.app"
WORKFLOW="e2e-dashboard.yaml"

# set_env_secret ENVIRONMENT NAME VALUE: a GitHub *environment* secret, which
# the workflow reads.
set_env_secret() {
  local environment="$1" name="$2" value="$3"
  if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
    if printf '%s' "$value" | gh secret set "$name" --env "$environment" >/dev/null 2>&1; then
      WRITTEN_SECRET+=("$environment/$name")
      printf '  %s✓ set%s %s secret %s\n' "$GREEN" "$RESET" "$environment" "$name"
      return
    fi
  fi
  SKIPPED+=("$environment secret $name (gh secret set $name --env $environment)")
  warn "skipped $environment secret $name. gh not ready, set it later"
}

TOTAL_STAGES=6

banner "Dashboard e2e probe account"

stage "WorkOS staging app: password auth and the local redirect"
say "The suites sign in through hosted AuthKit with an email + password user."
say "The pull request job runs the dashboard on the runner at localhost:3000,"
say "so that callback must be an allowed redirect."
open_url "https://dashboard.workos.com/"
step "Top left: the environment must be Staging (the dev stage's client)."
step "Authentication: Email + Password must be enabled."
step "Redirects: the list must contain http://localhost:3000/auth/callback"
step "  (it is there already if you sign in locally) and the dev dashboard's callback."
note "If a page looks different from this, follow the dashboard; these names are from the WorkOS docs."
pause "Both confirmed? Press Enter."

stage "WorkOS staging: create the probe user"
say "A dedicated user, not a personal one: its password lives in GitHub."
open_url "https://dashboard.workos.com/"
step "User Management → Users → Create user."
step "Email: something like cloud-agent@beeblast.co (a mailbox you can open once)."
step "Set a password. If the form offers 'email verified', tick it; otherwise"
step "  open the verification email WorkOS sends before the next stage."
step "Do not add the user to an organization: the first sign-in creates its own org,"
step "  backend account and default project on the dev stage."
ask E2E_EMAIL "Probe email:"
ask_secret E2E_PASSWORD "Probe password:"
write_env E2E_EMAIL "$E2E_EMAIL"
write_env E2E_PASSWORD "$E2E_PASSWORD"

stage "First sign-in: run the suite against the dev deployment"
say "This signs in as the probe, provisions its org and project, and runs the"
say "app suite. It proves the account before anything goes to GitHub."
if confirm "Run bun run test:app against $DEV_DASHBOARD now?"; then
  if (cd "$REPO_ROOT/apps/dashboard" && E2E_BASE_URL="$DEV_DASHBOARD" bun run test:app); then
    say "${GREEN}Suite passed.${RESET}"
    # CI drives this project, not whichever one home opens (it opens the latest).
    step "Pin it for CI: gh variable set DASHBOARD_E2E_PROJECT_ID --env development --body $(cat "$REPO_ROOT/apps/dashboard/e2e/.auth/project.txt")"
  else
    warn "Suite failed. Check the login (password auth, verified email) before continuing."
  fi
else
  note "Skipped. Run it later: cd apps/dashboard && E2E_BASE_URL=$DEV_DASHBOARD bun run test:app"
fi
pause

stage "GitHub 'development' environment: secrets the workflow reads"
say "The pull request job needs the probe login and the same WorkOS values the"
say "dashboard runs with locally (read from $ENV_FILE)."
WORKOS_API_KEY="$(_existing WORKOS_API_KEY || true)"
WORKOS_CLIENT_ID="$(_existing WORKOS_CLIENT_ID || true)"
WORKOS_COOKIE_PASSWORD="$(_existing WORKOS_COOKIE_PASSWORD || true)"
if [[ -z "$WORKOS_API_KEY" || -z "$WORKOS_CLIENT_ID" || -z "$WORKOS_COOKIE_PASSWORD" ]]; then
  warn "WORKOS_API_KEY, WORKOS_CLIENT_ID or WORKOS_COOKIE_PASSWORD is missing from $ENV_FILE."
  ask_secret WORKOS_API_KEY "WorkOS staging API key (sk_test_...):"
  ask WORKOS_CLIENT_ID "WorkOS staging client id (client_...):"
  ask_secret WORKOS_COOKIE_PASSWORD "WorkOS cookie password (32+ chars):"
fi
step "Secrets to set: DASHBOARD_E2E_EMAIL, DASHBOARD_E2E_PASSWORD, WORKOS_API_KEY,"
step "  WORKOS_CLIENT_ID, WORKOS_COOKIE_PASSWORD. The var NEXT_PUBLIC_CONVEX_URL already exists."
if confirm "Write these five secrets to the 'development' environment?"; then
  set_env_secret development DASHBOARD_E2E_EMAIL "$E2E_EMAIL"
  set_env_secret development DASHBOARD_E2E_PASSWORD "$E2E_PASSWORD"
  set_env_secret development WORKOS_API_KEY "$WORKOS_API_KEY"
  set_env_secret development WORKOS_CLIENT_ID "$WORKOS_CLIENT_ID"
  set_env_secret development WORKOS_COOKIE_PASSWORD "$WORKOS_COOKIE_PASSWORD"
else
  SKIPPED+=("development environment secrets")
fi
pause

stage "GitHub 'production' environment: optional"
say "After a main rollout the suites run against dashboard.broods.app, which"
say "signs in through the WorkOS Production environment: the same probe email, its own password."
if confirm "Create the probe in production now?"; then
  open_url "https://dashboard.workos.com/"
  step "Switch the environment to Production, then User Management → Users → Create user"
  step "  with the same email and a different password: cloud sessions hold the staging one."
  step "Radar → Restrictions: allow that email. Production shows CI a bot check otherwise."
  step "Sign in once at https://dashboard.broods.app as the probe: CI pins the project it opens."
  if confirm "Done in WorkOS? Write the project pin and the two login secrets to 'production'?"; then
    ask PROD_PROJECT_ID "Production project id (the URL segment after signing in):"
    if gh variable set DASHBOARD_E2E_PROJECT_ID --env production --body "$PROD_PROJECT_ID" >/dev/null 2>&1; then
      printf '  %s✓ set%s production variable DASHBOARD_E2E_PROJECT_ID\n' "$GREEN" "$RESET"
    else
      SKIPPED+=("production variable DASHBOARD_E2E_PROJECT_ID")
      warn "could not set the production project pin; CI keeps the old one"
    fi
    ask_secret PROD_PASSWORD "Production probe password (not kept in $ENV_FILE):"
    set_env_secret production DASHBOARD_E2E_EMAIL "$E2E_EMAIL"
    set_env_secret production DASHBOARD_E2E_PASSWORD "$PROD_PASSWORD"
  else
    SKIPPED+=("production environment secrets")
  fi
else
  note "Skipped. The 'deployed' job on main fails on its first step until these exist."
fi
pause

stage "Run the workflow once against dev"
say "Dispatches the 'deployed' job from the branch that carries the workflow."
say "The workflow file must already be pushed on that branch."
ask WORKFLOW_REF "Branch to dispatch from:"
if confirm "gh workflow run $WORKFLOW --ref $WORKFLOW_REF -f base_url=$DEV_DASHBOARD ?"; then
  if gh workflow run "$WORKFLOW" --ref "$WORKFLOW_REF" -f "base_url=$DEV_DASHBOARD"; then
    say "Dispatched. Watch it with: gh run list --workflow=$WORKFLOW"
  else
    warn "Dispatch failed; the workflow file must be on '$WORKFLOW_REF' on the remote."
  fi
else
  note "Skipped. Later: gh workflow run $WORKFLOW --ref <branch> -f base_url=$DEV_DASHBOARD"
fi
pause

finish
