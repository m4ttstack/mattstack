import { expect, test } from "bun:test";
import { brand, deriveBrand, validateBrandFile } from "../index.ts";
import { brandAssetsDir } from "../node.ts";

const FILE = {
  name: "newname",
  displayName: "Newname",
  repo: { owner: "m4ttstack", name: "newrepo" },
  assets: "brand/x",
  previousNames: ["oldest", "mattstack"],
  previousRepos: ["mattstack"],
  nextNames: ["later"],
};

test("allNames: next, current, previous newest first", () => {
  expect(deriveBrand(FILE).allNames).toEqual(["later", "newname", "mattstack", "oldest"]);
  expect(deriveBrand(FILE).allDevNames).toEqual(["later-dev", "newname-dev", "mattstack-dev", "oldest-dev"]);
});

test("derived names", () => {
  const b = deriveBrand(FILE);
  expect(b.devName).toBe("newname-dev");
  expect(b.bundleName("prod")).toBe("newname.app");
  expect(b.bundleName("dev")).toBe("newname-dev.app");
  expect(b.allBundleNames("dev")[0]).toBe("later-dev.app");
  expect(b.assetName("1.2.0")).toBe("newname-1.2.0.zip");
  expect(b.repoSlug).toBe("m4ttstack/newrepo");
  expect(b.feedUrl).toBe("https://github.com/m4ttstack/newrepo/releases/latest/download/appcast.xml");
  expect(b.allRepoNames).toEqual(["newrepo", "mattstack"]);
  expect(b.acceptedRepoNames).toEqual(["newrepo", "mattstack", "later", "newname", "oldest"]);
});

test("validation refuses bad shapes", () => {
  expect(() => validateBrandFile({ ...FILE, name: "New" })).toThrow(/name/);
  expect(() => validateBrandFile({ ...FILE, displayName: "Other" })).toThrow(/displayName/);
  expect(() => validateBrandFile({ ...FILE, nextNames: ["newname"] })).toThrow(/nextNames/);
  expect(() => validateBrandFile({ ...FILE, previousNames: ["later"] })).toThrow(/previousNames/);
});

test("validation refuses a misspelled field rather than dropping it", () => {
  expect(() => validateBrandFile({ ...FILE, nextName: ["later"] })).toThrow(/nextName/);
  expect(() => validateBrandFile({ ...FILE, repo: { ...FILE.repo, nmae: "x" } })).toThrow(/nmae/);
});

test("the real brand file is valid and says mattstack", () => {
  expect(brand.name).toBe("mattstack");
  expect(brand.allNames).toEqual(["horsey", "mattstack"]);
  expect(brand.bundleName("prod")).toBe("mattstack.app");
  expect(brandAssetsDir().endsWith("/brand/horsey")).toBe(true);
});
