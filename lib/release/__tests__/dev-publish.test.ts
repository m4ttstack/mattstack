import { describe, expect, test } from "bun:test";
import { brand, checkoutBrand } from "../../../packages/brand/src/index.ts";
import { mergeSums, publishDevApp, type DevPublishSeams } from "../dev-publish.ts";

describe("mergeSums", () => {
  test("appends a new line", () => {
    expect(mergeSums("aaa  mattstack-2.22.0.dmg\n", "mattstack-dev-2.22.0.zip", "bbb")).toBe("aaa  mattstack-2.22.0.dmg\nbbb  mattstack-dev-2.22.0.zip\n");
  });
  test("replaces a stale line for the same file", () => {
    expect(mergeSums("old  mattstack-dev-2.22.0.zip\naaa  x\n", "mattstack-dev-2.22.0.zip", "new")).toBe("aaa  x\nnew  mattstack-dev-2.22.0.zip\n");
  });
  test("replaces a stale binary-mode line for the same file", () => {
    expect(mergeSums("old *mattstack-dev-2.22.0.zip\n", "mattstack-dev-2.22.0.zip", "new")).toBe("new  mattstack-dev-2.22.0.zip\n");
  });
});

describe("publishDevApp", () => {
  // The fixture checkout has no brand file, so the code names the zip and app for the first name the product shipped under.
  const OLD = checkoutBrand(null);
  const ZIP = `${OLD.devName}-2.22.0.zip`;
  const input = { bundleDir: "/w/rt-dev-bundle", workDir: "/w", tag: "v2.22.0", version: "2.22.0", notaryProfile: "mattstack-notary" };
  function seams(failOn?: string) {
    const cmds: string[] = [];
    const cwds: Record<string, string | undefined> = {};
    const writes: Record<string, string> = {};
    const s: DevPublishSeams = {
      exec: async (argv, opts) => {
        const cmd = argv.join(" ") + (opts?.env?.NOTARY_PROFILE ? ` [NOTARY_PROFILE=${opts.env.NOTARY_PROFILE}]` : "");
        cmds.push(cmd);
        cwds[cmd] = opts?.cwd;
        if (failOn && cmd.includes(failOn)) return { stdout: "", stderr: "nope", exitCode: 1 };
        if (argv[0] === "shasum") return { stdout: `abc  /w/${ZIP}\n`, stderr: "", exitCode: 0 };
        return { stdout: "", stderr: "", exitCode: 0 };
      },
      sleep: async () => {},
      readFile: (path) => (path === "/w/sums/SHA256SUMS" ? "aaa  mattstack-2.22.0.dmg\n" : null),
      writeFile: async (path, content) => {
        writes[path] = content;
      },
    };
    return { s, cmds, cwds, writes };
  }

  test("notarizes, zips, uploads the zip, then the merged sums", async () => {
    const { s, cmds, cwds, writes } = seams();
    const r = await publishDevApp(s, input);
    expect(r).toEqual({ ok: true, detail: `${ZIP} notarized and attached to v2.22.0` });
    const notarize = `scripts/release/notarize.sh rt-tray/${OLD.bundleName("dev")} [NOTARY_PROFILE=mattstack-notary]`;
    const order = [
      notarize,
      `ditto -c -k --keepParent /w/rt-dev-bundle/rt-tray/${OLD.bundleName("dev")} /w/${ZIP}`,
      `shasum -a 256 /w/${ZIP}`,
      `gh release download v2.22.0 --repo ${brand.repoSlug} --pattern SHA256SUMS --dir /w/sums --clobber`,
      `gh release upload v2.22.0 /w/${ZIP} --repo ${brand.repoSlug} --clobber`,
      `gh release upload v2.22.0 /w/sums/SHA256SUMS --repo ${brand.repoSlug} --clobber`,
    ];
    let at = -1;
    for (const c of order) {
      const i = cmds.findIndex((x, idx) => idx > at && x === c);
      expect(i).toBeGreaterThan(at);
      at = i;
    }
    expect(cwds[notarize]).toBe("/w/rt-dev-bundle");
    expect(writes["/w/sums/SHA256SUMS"]).toBe(mergeSums("aaa  mattstack-2.22.0.dmg\n", ZIP, "abc"));
  });

  test("names the bundle and the zip from the release checkout's own brand", async () => {
    const { s, cmds } = seams();
    const sums = s.readFile;
    const renamed = { name: "newname", displayName: "Newname", repo: { owner: "m4ttstack", name: "mattstack" }, assets: "brand/mattstack", previousNames: ["mattstack"], previousRepos: [], nextNames: [] };
    s.readFile = (path) => (path === "/w/rt-dev-bundle/brand/brand.json" ? JSON.stringify(renamed) : sums(path));
    const r = await publishDevApp(s, input);
    expect(r).toEqual({ ok: true, detail: "newname-dev-2.22.0.zip notarized and attached to v2.22.0" });
    expect(cmds).toContain("scripts/release/notarize.sh rt-tray/newname-dev.app [NOTARY_PROFILE=mattstack-notary]");
    expect(cmds).toContain("ditto -c -k --keepParent /w/rt-dev-bundle/rt-tray/newname-dev.app /w/newname-dev-2.22.0.zip");
  });

  test("a failed zip upload never touches SHA256SUMS", async () => {
    const { s, cmds, writes } = seams(`${ZIP} --repo`);
    const r = await publishDevApp(s, input);
    expect(r.ok).toBe(false);
    expect(cmds.some((c) => c.includes("sums/SHA256SUMS --repo"))).toBe(false);
    expect(writes).toEqual({});
  });

  test("a failed notarization stops before zipping", async () => {
    const { s, cmds } = seams("notarize.sh");
    const r = await publishDevApp(s, input);
    expect(r).toMatchObject({ ok: false });
    expect(cmds.some((c) => c.startsWith("ditto"))).toBe(false);
  });

  test("an unreadable SHA256SUMS stops before uploading anything", async () => {
    const { s, cmds } = seams();
    s.readFile = () => null;
    const r = await publishDevApp(s, input);
    expect(r).toMatchObject({ ok: false });
    expect(cmds.some((c) => c.startsWith("gh release upload"))).toBe(false);
  });

  test("a SHA256SUMS write that throws is a failed publish, not a thrown run", async () => {
    const { s, cmds } = seams();
    s.writeFile = async () => {
      throw new Error("EACCES: permission denied");
    };
    const r = await publishDevApp(s, input);
    expect(r).toEqual({ ok: false, error: "writing the merged SHA256SUMS failed: EACCES: permission denied" });
    expect(cmds.some((c) => c.includes("sums/SHA256SUMS --repo"))).toBe(false);
  });

  test("a failed sums upload says the zip is already attached", async () => {
    const { s } = seams("sums/SHA256SUMS --repo");
    const r = await publishDevApp(s, input);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(`${ZIP} is attached`);
  });
});
