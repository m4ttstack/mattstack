# Sourced by build.sh and check-bundle.sh: the brand's names for one flavor.
#   source rt-tray/brand-env.sh <prod|dev>
# Sets BUNDLE_NAME (no .app), DISPLAY_NAME, URL_SCHEMES (one per line) and
# SU_FEED_URL, all read from brand/brand.json through scripts/brand.ts.

_brand_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

case "${1:-}" in
    prod|dev) ;;
    *) echo "✗ brand: flavor must be prod or dev, got '${1:-}'" >&2; exit 1 ;;
esac
command -v bun >/dev/null 2>&1 || { echo "✗ brand: bun is not on PATH, and the build reads its names through it" >&2; exit 1; }

_brand_get() {
    local value
    value="$(bun "$_brand_root/scripts/brand.ts" get "$1")" && [ -n "$value" ] \
        || { echo "✗ brand: cannot read $1 from brand/brand.json" >&2; return 1; }
    printf '%s' "$value"
}

if [ "$1" = dev ]; then
    BUNDLE_NAME="$(_brand_get devName)" || exit 1
    DISPLAY_NAME="$BUNDLE_NAME"
else
    BUNDLE_NAME="$(_brand_get name)" || exit 1
    DISPLAY_NAME="$(_brand_get displayName)" || exit 1
fi
URL_SCHEMES="$(_brand_get allNames)" || exit 1
SU_FEED_URL="$(_brand_get feedUrl)" || exit 1
unset -f _brand_get
unset _brand_root
