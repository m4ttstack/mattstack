#!/bin/bash
# Wrap a built mattstack.app in a DMG shaped like the release artifact.
# Usage: make-dmg.sh <mattstack.app> <out.dmg>
set -euo pipefail
source "$(cd "$(dirname "$0")/.." && pwd)/lib/common.sh"
vm_need_brand
APP="${1:-}"; OUT="${2:-}"
[ -d "$APP" ] && [ -n "$OUT" ] || vm_die "usage: make-dmg.sh <$BRAND_APP> <out.dmg>"
[ "$(basename "$APP")" = "$BRAND_APP" ] || vm_die "bundle must be named $BRAND_APP (got $(basename "$APP"))"
REL="$VM_ROOT/../../scripts/release"
if [ -x "$REL/make-dmg.sh" ]; then
  # L4's recipe is the artifact under test once it exists.
  "$REL/make-dmg.sh" "$APP" "$OUT"
else
  STAGE=$(mktemp -d); trap 'rm -rf "$STAGE"' EXIT
  ditto "$APP" "$STAGE/$BRAND_APP"
  ln -s /Applications "$STAGE/Applications"
  rm -f "$OUT"
  hdiutil create -quiet -volname "$BRAND_DISPLAY" -srcfolder "$STAGE" -ov -format UDZO "$OUT"
fi
vm_log "dmg → $OUT ($(du -h "$OUT" | cut -f1))"
