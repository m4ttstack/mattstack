// brand/brand.json
var brand_default = {
  $schema: "./brand.schema.json",
  name: "mattstack",
  displayName: "mattstack",
  repo: { owner: "m4ttstack", name: "mattstack" },
  assets: "brand/horsey",
  previousNames: [],
  previousRepos: [],
  nextNames: ["horsey"]
};

// packages/brand/src/derive.ts
function derive(input) {
  const { $schema: _editorOnly, ...file } = input;
  const list = (items) => Object.freeze(items);
  const devName = `${file.name}-dev`;
  const repoSlug = `${file.repo.owner}/${file.repo.name}`;
  const allNames = list([
    ...file.nextNames,
    file.name,
    ...[...file.previousNames].reverse()
  ]);
  const allDevNames = list(allNames.map((n) => `${n}-dev`));
  const allRepoNames = list([
    file.repo.name,
    ...[...file.previousRepos].reverse()
  ]);
  const acceptedRepoNames = list([...new Set([...allRepoNames, ...allNames])]);
  return Object.freeze({
    ...file,
    repo: Object.freeze({ ...file.repo }),
    previousNames: list([...file.previousNames]),
    previousRepos: list([...file.previousRepos]),
    nextNames: list([...file.nextNames]),
    devName,
    repoSlug,
    feedUrl: `https://github.com/${repoSlug}/releases/latest/download/appcast.xml`,
    allNames,
    allDevNames,
    allRepoNames,
    acceptedRepoNames,
    bundleName: (f) => `${f === "dev" ? devName : file.name}.app`,
    allBundleNames: (f) => list((f === "dev" ? allDevNames : allNames).map((n) => `${n}.app`)),
    assetName: (version) => `${file.name}-${version}.zip`
  });
}

// packages/brand/src/names.ts
var brand = derive(brand_default);

// packages/mod-kit/src/patterns/hideable-pane.tsx
var DEFAULT_BAND_LABEL = `${brand.displayName} waiting`;
async function showPane($, pane, title) {
  const opened = await $.ui.open({ id: pane.id, title, focus: true });
  $.ui.invalidate("ui.render");
  return opened.isPlaced;
}
async function paneMessage($, e, pane, waiting) {
  const message = e.data;
  if (message?.type === "reopen" && waiting && waiting.formId === message.formId)
    await showPane($, pane, waiting.title);
  if (message?.type === "hide" && e.requestId === pane.id)
    await $.ui.close({ id: pane.id });
}
var wheels = new Map;
// mods/kit-gallery/src/register.tsx
var PANE = "kit-gallery";
var TITLE = "Kit gallery";
var GALLERY_PANE = { id: PANE };
function register(on) {
  on("session.start", async ($, e, next) => {
    await $.command.register({ name: "kit-gallery", description: "Open the mod kit gallery: every kit piece, drawn live" });
    return next(e);
  });
  on("command.run", { command: "kit-gallery" }, async ($) => {
    await showPane($, GALLERY_PANE, TITLE);
    return { text: `${TITLE} opened.` };
  });
  on("ui.message", async ($, e, next) => {
    await paneMessage($, e, GALLERY_PANE, undefined);
    return next(e);
  });
  on("ui.render", { component: "Pane", requestId: "kit-gallery" }, async ($, e) => {
    const els = $.ui.resolve(e);
    const { Box, Text } = els;
    const Client = "Client" in els ? els.Client : undefined;
    if (!Client)
      return /* @__PURE__ */ h(Text, {
        dimColor: true
      }, "This screen can't draw the gallery. Open it in the terminal or the desktop app.");
    return /* @__PURE__ */ h(Box, {
      flexDirection: "column",
      paddingX: 1
    }, /* @__PURE__ */ h(Client, {
      key: "gallery",
      module: "./gallery.js",
      props: { cols: (e.props.bodyColumns ?? 60) - 2 }
    }));
  });
}
export {
  register
};
