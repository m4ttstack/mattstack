#!/usr/bin/env bash
# Pages serves every file under the deploy root, and `pages deploy .` has no
# working exclude (.assetsignore is a Workers-assets feature, not a Pages one).
# So the deploy root is assembled from an allowlist, which keeps docs/, the
# .pen design source and tests off the public site.
set -euo pipefail
cd "$(dirname "$0")"

OUT="${1:-dist}"
rm -rf "$OUT"
mkdir -p "$OUT"

cp index.html "$OUT/"
# The root icons exist only when the brand set turns its favicon slot on.
for f in favicon.ico favicon.svg apple-touch-icon.png; do
  if [ -f "$f" ]; then cp "$f" "$OUT/"; fi
done
for dir in assets join holding; do
  cp -R "$dir" "$OUT/"
done
find "$OUT" -name '*.test.js' -delete

# The pages carry @@BRAND_NAME@@ and @@BRAND_REPO@@ for the brand's display name and repo, and
# @@BRAND_NAME_CAP@@ for the display name opening a sentence (perl's \u: macOS bash 3.2 has no ${x^}).
BRAND_NAME="$(bun ../../scripts/brand.ts get displayName)"
BRAND_REPO="$(bun ../../scripts/brand.ts get repoSlug)"
[ -n "$BRAND_NAME" ] && [ -n "$BRAND_REPO" ] || { echo "build.sh: could not read the brand's names" >&2; exit 1; }
export BRAND_NAME BRAND_REPO
find "$OUT" \( -name '*.html' -o -name '*.js' \) -exec perl -pi -e 's/\@\@BRAND_NAME_CAP\@\@/\u$ENV{BRAND_NAME}/g; s/\@\@BRAND_NAME\@\@/$ENV{BRAND_NAME}/g; s/\@\@BRAND_REPO\@\@/$ENV{BRAND_REPO}/g' {} +
