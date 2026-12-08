import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { brand, deriveBrand } from "../../packages/brand/src/index.ts";
import { type AssetSet, readAssetSet } from "../../packages/brand/src/set.ts";
import { applyProjectYml, PLUGIN_BRAND, PROJECT_YML, renderBrandSwift, renderPluginBrand, renderSchema, renderSetSchema, SCHEMA, SET_SCHEMA, SWIFT } from "../gen-brand.ts";

const FIXTURE = {
  name: "newname",
  displayName: "Newname",
  repo: { owner: "m4ttstack", name: "newrepo" },
  assets: "brand/x",
  previousNames: ["oldest", "mattstack"],
  previousRepos: ["mattstack"],
  nextNames: ["later"],
};

const SET: AssetSet = {
  name: "x",
  splash: "stack",
  menuBar: "wordmark",
  docsLogo: "docs/app-icon.png",
  slots: { og: false, favicon: false },
};

describe("files generated from brand/brand.json by scripts/gen-brand.ts", () => {
  test("Swift lists every code variant and picks the set's", () => {
    const out = renderBrandSwift(deriveBrand(FIXTURE), SET);
    for (const line of ["    public enum Splash: Sendable { case stack }", "    public enum MenuBar: Sendable { case wordmark }"])
      expect(out).toContain(line);
    const picked = renderBrandSwift(deriveBrand(FIXTURE), { ...SET, splash: "zzsplash" as never, menuBar: "zzmark" as never });
    expect(picked).toContain("    public static let splash: Splash = .zzsplash");
    expect(picked).toContain("    public static let menuBar: MenuBar = .zzmark");
  });

  test("Brand.swift is current", () => {
    expect(readFileSync(SWIFT, "utf8")).toBe(renderBrandSwift(brand, readAssetSet()));
  });

  test("project.yml's brand fields are current", () => {
    const yml = readFileSync(PROJECT_YML, "utf8");
    expect(yml).toBe(applyProjectYml(yml, brand));
  });

  test("the mattstack plugin's hook brand module is current", () => {
    expect(readFileSync(PLUGIN_BRAND, "utf8")).toBe(renderPluginBrand(brand));
  });

  test("the hook brand module carries the display name and the app's bundle", () => {
    const out = renderPluginBrand(deriveBrand(FIXTURE));
    expect(out).toContain('displayName: "Newname"');
    expect(out).toContain('app: "newname.app"');
  });

  test("brand.schema.json is current", () => {
    expect(readFileSync(SCHEMA, "utf8")).toBe(renderSchema());
  });

  test("set.schema.json is current", () => {
    expect(readFileSync(SET_SCHEMA, "utf8")).toBe(renderSetSchema());
  });

  test("project.yml marks the lines the generator owns", () => {
    expect(readFileSync(PROJECT_YML, "utf8").match(/# generated from brand\/brand\.json by scripts\/gen-brand\.ts/g)?.length).toBe(4);
  });

  test("Swift lists every name in lookup order", () => {
    expect(renderBrandSwift(deriveBrand(FIXTURE), SET)).toContain(
      'public static let allNames = ["later", "newname", "mattstack", "oldest"]'
    );
  });

  test("Swift lists the current repo name, then the previous ones newest first", () => {
    expect(renderBrandSwift(deriveBrand(FIXTURE), SET)).toContain('public static let allRepoNames = ["newrepo", "mattstack"]');
  });

  test("project.yml takes the display names and keeps the identities", () => {
    const out = applyProjectYml(readFileSync(PROJECT_YML, "utf8"), deriveBrand(FIXTURE));
    expect(out).toContain("CFBundleDisplayName: Newname\n");
    expect(out).toContain("CFBundleName: Newname\n");
    expect(out).toContain("CFBundleName: newname-dev\n");
    expect(out).toContain("CFBundleURLSchemes: [later, newname, mattstack, oldest]");
    expect(out).toContain("SUFeedURL: https://github.com/m4ttstack/newrepo/releases/latest/download/appcast.xml");
    expect(out).toContain("  mattstack:\n");
    expect(out).toContain("PRODUCT_NAME: mattstack\n");
    expect(out).toContain("CFBundleExecutable: mattstack\n");
  });
});
