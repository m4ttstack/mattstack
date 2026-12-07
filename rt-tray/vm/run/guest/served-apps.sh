#!/bin/bash
# Sourced by assert-installed.sh and trigger-update.sh, which define ok/bad and LOGS.
# The expected set is deps.lock's serve rows, never a list kept here.
SERVED_JQ_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/jq"
# BRAND_NAME, BRAND_DISPLAY, BRAND_APP and APP_EXE, staged beside the guest scripts by the host (vm_brand_env in lib/common.sh).
if [ -f "${SERVED_JQ_DIR%/jq}/brand.env" ]; then . "${SERVED_JQ_DIR%/jq}/brand.env"; fi
: "${SERVED_APP:=/Applications/${BRAND_APP:?brand.env is missing beside the guest scripts (the host stages it)}}"
: "${SERVED_CURL:=curl}"
: "${SERVED_LAUNCHCTL:=launchctl}"
: "${SERVED_POLL_S:=5}"
: "${SERVED_PROXY_WAIT_S:=30}"
[[ "$SERVED_PROXY_WAIT_S" =~ ^0*[1-9][0-9]*$ ]] || SERVED_PROXY_WAIT_S=30
[[ "$SERVED_POLL_S" =~ ^0*[1-9][0-9]*$ ]] || SERVED_POLL_S=5
SERVED_PROXY_WAIT_S=$((10#$SERVED_PROXY_WAIT_S)) SERVED_POLL_S=$((10#$SERVED_POLL_S))
SERVED_JQ="$SERVED_APP/Contents/Helpers/jq"

served_deck_port() {
  local p
  p=$("$SERVED_JQ" -r '.port // empty' "$HOME/.mattstack/deck/api.json" 2>/dev/null)
  [ -n "$p" ] || p=$("$SERVED_JQ" -r '.apps.deck.port // empty' "$HOME/.mattstack/deck/registry.json" 2>/dev/null)
  printf '%s' "$p"
}

served_snapshot() {  # <dir>: status.json, apps.json, routes.json and launchd.json for one verdict pass
  local dir="$1" port n
  port=$(served_deck_port)
  if [ -n "$port" ] && "$SERVED_CURL" -sf --max-time 10 "http://127.0.0.1:$port/api/v1/status" > "$dir/status.raw" 2>/dev/null \
     && "$SERVED_JQ" -e 'type == "object"' "$dir/status.raw" >/dev/null 2>&1; then
    cp "$dir/status.raw" "$dir/status.json"
  else
    echo null > "$dir/status.json"
  fi
  if [ -n "$port" ] && "$SERVED_CURL" -sf --max-time 10 "http://127.0.0.1:$port/api/v1/apps" > "$dir/apps.raw" 2>/dev/null \
     && "$SERVED_JQ" -e 'type == "object"' "$dir/apps.raw" >/dev/null 2>&1; then
    cp "$dir/apps.raw" "$dir/apps.json"
  else
    echo null > "$dir/apps.json"
  fi
  if ! "$SERVED_JQ" -e 'type == "array"' "$HOME/.portless/routes.json" > /dev/null 2>&1; then
    echo null > "$dir/routes.json"
  else
    cp "$HOME/.portless/routes.json" "$dir/routes.json"
  fi
  for n in $("$SERVED_JQ" -r '.apps[].name, .tools[]' "$dir/catalog.json"); do
    "$SERVED_LAUNCHCTL" print "gui/$(id -u)/com.mattstack.deck.$n" > "$dir/launchctl-$n.txt" 2>&1
    "$SERVED_JQ" -R -s -c -f "$SERVED_JQ_DIR/launchctl-print.jq" < "$dir/launchctl-$n.txt" \
      | "$SERVED_JQ" -c --arg n "$n" '{($n): .}'
  done | "$SERVED_JQ" -s 'add // {}' > "$dir/launchd.json"
}

served_catalog() {  # <dir>: catalog.json from the bundle's deps.lock, or one bad line
  local lock="$SERVED_APP/Contents/Resources/deps.lock"
  "$SERVED_JQ" -c -f "$SERVED_JQ_DIR/catalog.jq" "$lock" > "$1/catalog.json" 2> "$1/catalog.stderr" && return 0
  bad "cannot read the served-app catalog from $lock: $(head -c 200 "$1/catalog.stderr")"
  return 1
}

record_served_jobs() {  # <log-name>: writes $LOGS/<log-name>/launchd.json for assert_served_apps' third argument
  local dir="$LOGS/$1"
  mkdir -p "$dir"
  served_catalog "$dir" && served_snapshot "$dir"
}

assert_served_apps() {  # <log-name> <timeout-s> [<launchd.json from record_served_jobs>]
  local dir="$LOGS/$1" deadline=$((SECONDS + $2)) before="${3:-}" verdict kind msg
  mkdir -p "$dir"
  served_catalog "$dir" || return
  if [ -z "$before" ]; then
    before="$dir/before.json"; echo null > "$before"
  elif [ ! -f "$before" ]; then
    bad "no pre-update launchd snapshot at $before"
    return
  fi
  while :; do
    served_snapshot "$dir"
    verdict=$("$SERVED_JQ" -r -n \
      --slurpfile catalog "$dir/catalog.json" --slurpfile status "$dir/status.json" \
      --slurpfile launchd "$dir/launchd.json" --slurpfile routes "$dir/routes.json" \
      --slurpfile apps "$dir/apps.json" \
      --slurpfile before "$before" \
      --arg helpers "$SERVED_APP/Contents/Helpers" --arg home "$HOME" \
      -f "$SERVED_JQ_DIR/served-verdict.jq" 2> "$dir/verdict.stderr") \
      || verdict="bad"$'\t'"served-verdict.jq failed: $(tr "\n" " " < "$dir/verdict.stderr" | head -c 200)"
    grep -q '^bad' <<< "$verdict" || break
    [ "$SECONDS" -lt "$deadline" ] || break
    sleep "$SERVED_POLL_S"
  done
  while IFS=$'\t' read -r kind msg; do
    case "$kind" in
      ok)  ok "$msg";;
      bad) bad "$msg";;
      *)   bad "served-verdict.jq printed an unexpected line: $kind $msg";;
    esac
  done <<< "$verdict"
}

# An app restarted by an update can take a few seconds to listen behind its route.
served_proxy_answers() {  # <host> [curl flag...]
  local h="$1" end=$((SECONDS + SERVED_PROXY_WAIT_S)) left
  shift
  while :; do
    left=$((end - SECONDS))
    [ "$left" -ge 1 ] || left=1
    [ "$left" -le 10 ] || left=10
    "$SERVED_CURL" -fsS "$@" --max-time "$left" "https://$h" >/dev/null 2>&1 && return 0
    [ $((SECONDS + SERVED_POLL_S)) -lt "$end" ] || return 1
    sleep "$SERVED_POLL_S"
  done
}

assert_mattstack_routes() {  # <trusted|untrusted> <log-name>
  local mode="$1" hosts h app disabled
  cp "$HOME/.portless/routes.json" "$LOGS/$2-routes.json" 2>/dev/null
  hosts=$("$SERVED_JQ" -r '.[].hostname | select(endswith(".mattstack"))' "$HOME/.portless/routes.json" 2>/dev/null)
  if [ -z "$hosts" ]; then
    bad "no .mattstack route in ~/.portless/routes.json for the proxy to serve"
    return
  fi
  for h in $hosts; do
    app="${h%.mattstack}"
    # A disabled app keeps its portless alias with an idle upstream: deck's
    # own apps.json (from assert_served_apps' snapshot) is the one place that
    # says so, so a missing or null snapshot leaves every app untouched here.
    disabled=$("$SERVED_JQ" -r --arg n "$app" '(.apps // [])[] | select(.name == $n) | .enabled == false' "$LOGS/assert-served/apps.json" 2>/dev/null)
    if [ "$disabled" = "true" ]; then
      ok "$h: disabled, route kept, upstream idle"
      continue
    fi
    if [ "$mode" = untrusted ]; then
      # Serving and being trusted are separate claims: curl without --insecure
      # uses the same trust store a browser does.
      served_proxy_answers "$h" --insecure \
        && ok "$h answers over https through the untrusted proxy" \
        || bad "$h is routed but does not answer through the proxy"
      # 60 is curl's certificate-verification failure; any other failure proves nothing about trust.
      "$SERVED_CURL" -fsS --max-time 10 "https://$h" >/dev/null 2>&1
      case $? in
        0)  bad "$h verified against the system trust store, so the certificate was not declined";;
        60) ok "$h is not trusted yet, as the declined scenario expects";;
        *)  bad "$h could not be reached to check its trust";;
      esac
    else
      served_proxy_answers "$h" \
        && ok "$h answers over https through the proxy" \
        || bad "$h is routed but does not answer through the proxy"
    fi
  done
}
