// The two-tone wordmark is v2.39.0 art that a name fill cannot reproduce, so it stays literal markup.
export const WORDMARK_FILES = [
  "sites/home/index.html",
  "sites/home/join/index.html",
  "sites/home/holding/index.html",
  "sites/docs/src/theme/Navbar/Logo/index.tsx",
];

/** `>` and its spacing, the first half, the tag, the second half. */
export const WORDMARK = /(>\s*)([A-Za-z]+)<(em|span)>([A-Za-z]+)<\/\3>/g;
