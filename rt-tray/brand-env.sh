# shellcheck shell=bash disable=SC2034  # the scripts that source this file read its variables
# Sourced by build.sh and check-bundle.sh: the brand's names for one flavor.
#   source rt-tray/brand-env.sh <prod|dev>
# Sets BUNDLE_NAME (no .app), ALL_BUNDLE_NAMES (every name this flavor has
# shipped or will ship under, space separated), DISPLAY_NAME, URL_SCHEMES (one
# per line) and SU_FEED_URL, all read from brand/brand.json through
# scripts/brand.ts. brand_process_pattern <executable> prints an extended
# regex matching this flavor's running tray under any of those names.

_brand_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

case "${1:-}" in
    prod|dev) ;;
    *) echo "✗ brand: flavor must be prod or dev, got '${1:-}'" >&2; exit 1 ;;
esac
command -v bun >/dev/null 2>&1 || { echo "✗ brand: bun is not on PATH, and the build reads its names through it" >&2; exit 1; }

_brand_env="$(bun "$_brand_root/scripts/brand.ts" env "$1")" \
    || { echo "✗ brand: cannot read the $1 names from brand/brand.json" >&2; exit 1; }
BUNDLE_NAME="" ALL_BUNDLE_NAMES="" DISPLAY_NAME="" URL_SCHEMES="" SU_FEED_URL=""
while IFS='=' read -r _brand_key _brand_value; do
    case "$_brand_key" in
        BUNDLE_NAME) BUNDLE_NAME="$_brand_value" ;;
        ALL_BUNDLE_NAMES) ALL_BUNDLE_NAMES="$_brand_value" ;;
        DISPLAY_NAME) DISPLAY_NAME="$_brand_value" ;;
        URL_SCHEMES) URL_SCHEMES="${_brand_value// /$'\n'}" ;;
        SU_FEED_URL) SU_FEED_URL="$_brand_value" ;;
    esac
done <<< "$_brand_env"
for _brand_key in BUNDLE_NAME ALL_BUNDLE_NAMES DISPLAY_NAME URL_SCHEMES SU_FEED_URL; do
    [ -n "${!_brand_key}" ] || { echo "✗ brand: cannot read $_brand_key from brand/brand.json" >&2; exit 1; }
done
unset _brand_root _brand_env _brand_key _brand_value

# The executable is the flavor's identity and never renames; the bundle around
# it may carry any of the flavor's names. Names are lowercase letters and
# digits, so none needs escaping.
brand_process_pattern() {
    printf '/(%s)\\.app/Contents/MacOS/%s( |$)' "${ALL_BUNDLE_NAMES// /|}" "$1"
}
