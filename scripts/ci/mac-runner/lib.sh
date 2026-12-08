# shellcheck shell=bash
# Sourced by install.sh and uninstall.sh: where the runner scripts find bun and
# the repo slug.

: "${HOOK_DIR:=/usr/local/mattstack-ci}"
_mac_runner_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"

# The app's bundled bun, found by the app's bundle id: the bundle's file name
# follows the brand, and reading the brand takes bun.
app_bun() {
  local app
  for app in "${MAC_RUNNER_APPS:-/Applications}"/*.app; do
    [ "$(plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist" 2>/dev/null)" = com.mattstack.app ] || continue
    [ -x "$app/Contents/Helpers/bun" ] && { printf '%s\n' "$app/Contents/Helpers/bun"; return 0; }
  done
  return 1
}

# PATH's bun, then the copy install.sh left for the hook, then the app's: a
# retired Mac may have neither bun on PATH nor the app.
runner_bun() {
  command -v bun && return 0
  [ -x "$HOOK_DIR/bun" ] && { printf '%s\n' "$HOOK_DIR/bun"; return 0; }
  app_bun
}

# The slug install.sh wrote beside the rule, else the checkout's brand.
runner_repo() {
  local bun
  if [ -s "$HOOK_DIR/repo" ]; then head -1 "$HOOK_DIR/repo"; return 0; fi
  bun=$(runner_bun) || return 1
  "$bun" "$_mac_runner_root/scripts/brand.ts" get repoSlug
}
