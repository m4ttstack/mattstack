import { describe, expect, test } from "bun:test";
import { fakeProbes } from "../../setup/__tests__/fakes.ts";
import { chooseDevRelease, devReleaseCandidates, expectedSha, installDevAppFromRelease, listDevReleases, readInstalledDevApp } from "../dev-app.ts";
import { brand } from "../../../packages/brand/src/index.ts";
import { fixtureBrand } from "../../../packages/brand/test/fixture.ts";

const two = fixtureBrand({ nextNames: ["other"] });
const DEV_APP = `${brand.name}-dev.app`;

const rel = (tag: string, assets: string[], extra: object = {}) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  assets: assets.map((name) => ({ name, browser_download_url: `https://dl/${tag}/${name}` })),
  ...extra,
});

describe("devReleaseCandidates", () => {
  test("keeps releases that carry a dev zip and SHA256SUMS, newest first", () => {
    const json = JSON.stringify([
      rel("v2.23.0", ["mattstack-2.23.0.dmg", "SHA256SUMS"]),
      rel("v2.22.0", ["mattstack-dev-2.22.0.zip", "SHA256SUMS"]),
      rel("v2.21.1", ["mattstack-dev-2.21.1.zip", "SHA256SUMS"], { prerelease: true }),
      rel("v2.21.0", ["mattstack-dev-2.21.0.zip", "SHA256SUMS"]),
    ]);
    expect(devReleaseCandidates(json).map((r) => r.version)).toEqual(["2.22.0", "2.21.0"]);
  });

  test("a release whose dev zip carries a name outside the brand is no candidate", () => {
    expect(devReleaseCandidates(JSON.stringify([rel("v2.22.0", ["other-dev-2.22.0.zip", "SHA256SUMS"])]))).toEqual([]);
  });

});

describe("devReleaseCandidates under a brand with a next name", () => {
  test("a release published under another of the product's names keeps its own dev zip name", async () => {
    const json = JSON.stringify([rel("v2.22.0", ["other-dev-2.22.0.zip", "SHA256SUMS"])]);
    const [release] = devReleaseCandidates(json, two);
    expect(release).toMatchObject({ version: "2.22.0", zipName: "other-dev-2.22.0.zip", zipUrl: "https://dl/v2.22.0/other-dev-2.22.0.zip" });
    const p = fakeProbes({ fetch: async () => ({ status: 200, headers: {}, body: "ddd  other-dev-2.22.0.zip\n" }) });
    expect(await chooseDevRelease(p, [release!])).toMatchObject({ sha: "ddd" });
    expect(devReleaseCandidates(json)).toEqual([]);
  });
});

describe("listDevReleases under a brand with a next name", () => {
  test("lists the releases whose dev zip carries the next name", async () => {
    const json = JSON.stringify([rel("v2.22.0", ["other-dev-2.22.0.zip", "SHA256SUMS"])]);
    const p = Object.assign(fakeProbes({ exec: async () => ({ code: 0, stdout: json, stderr: "" }) }), { brand: two });
    expect((await listDevReleases(p, ["gh"])).map((r) => r.zipName)).toEqual(["other-dev-2.22.0.zip"]);
  });
});

describe("expectedSha", () => {
  test("finds the file's line", () => {
    const sums = "aaa  mattstack-2.22.0.dmg\nbbb  mattstack-dev-2.22.0.zip\n";
    expect(expectedSha(sums, "mattstack-dev-2.22.0.zip")).toBe("bbb");
    expect(expectedSha(sums, "mattstack-dev-2.21.0.zip")).toBeNull();
  });
});

describe("chooseDevRelease", () => {
  test("skips a release whose SHA256SUMS has no dev zip line yet (Review Focus 4)", async () => {
    const candidates = devReleaseCandidates(
      JSON.stringify([rel("v2.22.0", ["mattstack-dev-2.22.0.zip", "SHA256SUMS"]), rel("v2.21.0", ["mattstack-dev-2.21.0.zip", "SHA256SUMS"])]),
    );
    const p = fakeProbes({
      fetch: async (url) => ({ status: 200, headers: {}, body: url.includes("v2.22.0") ? "aaa  mattstack-2.22.0.dmg\n" : "ccc  mattstack-dev-2.21.0.zip\n" }),
    });
    expect(await chooseDevRelease(p, candidates)).toMatchObject({ release: { version: "2.21.0" }, sha: "ccc" });
  });
  test("none usable is null", async () => {
    expect(await chooseDevRelease(fakeProbes(), [])).toBeNull();
  });
});

describe("readInstalledDevApp", () => {
  test("reads version and the release-build key", async () => {
    const p = fakeProbes({
      files: { [`/Applications/${DEV_APP}/Contents/Info.plist`]: "" },
      exec: (argv) => {
        if (argv.includes("CFBundleShortVersionString")) return { code: 0, stdout: "2.22.0\n", stderr: "" };
        if (argv.includes("MSDevReleaseBuild")) return { code: 0, stdout: "true\n", stderr: "" };
        return { code: 1, stdout: "", stderr: "" };
      },
    });
    expect(await readInstalledDevApp(p)).toEqual({ version: "2.22.0", releaseBuild: true });
  });
  test("a local build has no key: releaseBuild false", async () => {
    const p = fakeProbes({
      files: { [`/Applications/${DEV_APP}/Contents/Info.plist`]: "" },
      exec: (argv) => (argv.includes("CFBundleShortVersionString") ? { code: 0, stdout: "2.21.0\n", stderr: "" } : { code: 1, stdout: "", stderr: "not found" }),
    });
    expect(await readInstalledDevApp(p)).toEqual({ version: "2.21.0", releaseBuild: false });
  });
  test("not installed is null", async () => {
    expect(await readInstalledDevApp(fakeProbes())).toBeNull();
  });
  test("reads the dev app installed as other-dev.app, under a brand with that next name", async () => {
    const p = Object.assign(
      fakeProbes({
        files: { "/Applications/other-dev.app/Contents/Info.plist": "" },
        dirs: { "/Applications/other-dev.app": ["Contents"] },
        exec: (argv) => (argv.includes("/Applications/other-dev.app/Contents/Info.plist") && argv.includes("CFBundleShortVersionString") ? { code: 0, stdout: "2.23.0\n", stderr: "" } : { code: 1, stdout: "", stderr: "" }),
      }),
      { brand: two },
    );
    expect(await readInstalledDevApp(p)).toEqual({ version: "2.23.0", releaseBuild: false });
  });
});

describe("installDevAppFromRelease", () => {
  const chosen = { release: { tag: "v2.22.0", version: "2.22.0", zipName: "mattstack-dev-2.22.0.zip", zipUrl: "https://dl/z", sumsUrl: "https://dl/s" }, sha: "good" };
  test("a checksum mismatch stops before anything is unpacked or swapped", async () => {
    const p = fakeProbes({
      exec: (argv) => (argv[0] === "shasum" ? { code: 0, stdout: "bad  /scratch/mattstack-dev-2.22.0.zip\n", stderr: "" } : { code: 0, stdout: "", stderr: "" }),
    });
    const swaps: string[] = [];
    const s = {
      probes: p,
      swap: {
        exec: async (a: string[]) => {
          swaps.push(a.join(" "));
          return { stdout: "", stderr: "", exitCode: 0 };
        },
        sleep: async () => {},
      },
      download: async () => {},
      scratchDir: () => "/scratch",
    };
    await expect(installDevAppFromRelease(s as never, chosen)).rejects.toMatchObject({ code: "dev-zip-checksum" });
    expect(p.calls.exec.some((a) => a[0] === "ditto")).toBe(false);
    expect(swaps).toEqual([]);
  });
  function swapSeams(p: ReturnType<typeof fakeProbes>, failOn?: string) {
    const swaps: string[] = [];
    const s = {
      probes: p,
      swap: {
        exec: async (a: string[]) => {
          const cmd = a.join(" ");
          swaps.push(cmd);
          if (failOn && cmd.startsWith(failOn)) return { stdout: "", stderr: "Operation not permitted", exitCode: 1 };
          return { stdout: "", stderr: "", exitCode: a[0] === "pgrep" ? 1 : 0 };
        },
        sleep: async () => {},
      },
      download: async () => {},
      scratchDir: () => "/scratch",
    };
    return { s, swaps };
  }
  const shaOk = (argv: string[]) => (argv[0] === "shasum" ? { code: 0, stdout: "good  x\n", stderr: "" } : { code: 0, stdout: "", stderr: "" });
  const directCopy = ["ditto", `/scratch/unpacked/${DEV_APP}`, `/Applications/${DEV_APP}`];

  test("a bundle with no readable Info.plist is swapped, never copied over in place", async () => {
    const p = fakeProbes({ files: { [`/scratch/unpacked/${DEV_APP}/Contents/Info.plist`]: "" }, dirs: { [`/Applications/${DEV_APP}`]: ["Contents"] }, exec: shaOk });
    const { s, swaps } = swapSeams(p);
    expect(await installDevAppFromRelease(s as never, chosen)).toEqual({ swapped: true, relaunchedPid: null });
    expect(p.calls.exec).not.toContainEqual(directCopy);
    expect(swaps).toContain(`mv /Applications/${DEV_APP} /Applications/${DEV_APP}.update-machine-old`);
  });
  test("an older installed version goes through the swap", async () => {
    const p = fakeProbes({ files: { [`/Applications/${DEV_APP}/Contents/Info.plist`]: "", [`/scratch/unpacked/${DEV_APP}/Contents/Info.plist`]: "" }, dirs: { [`/Applications/${DEV_APP}`]: ["Contents"] }, exec: shaOk });
    const { s, swaps } = swapSeams(p);
    expect(await installDevAppFromRelease(s as never, chosen)).toEqual({ swapped: true, relaunchedPid: null });
    expect(p.calls.exec).not.toContainEqual(directCopy);
    expect(swaps).toContain(`ditto /scratch/unpacked/${DEV_APP} /Applications/${DEV_APP}`);
  });
  describe("under a brand with a next name", () => {
    const withTwo = (opts: Parameters<typeof fakeProbes>[0]) => Object.assign(fakeProbes(opts), { brand: two });

    test("a zip holding other-dev.app goes to the default path when no dev app is installed", async () => {
      const p = withTwo({ files: { "/scratch/unpacked/other-dev.app/Contents/Info.plist": "" }, exec: shaOk });
      const { s } = swapSeams(p);
      expect(await installDevAppFromRelease(s as never, chosen)).toEqual({ swapped: false, relaunchedPid: null });
      expect(p.calls.exec).toContainEqual(["ditto", "/scratch/unpacked/other-dev.app", `/Applications/${DEV_APP}`]);
    });
    test("a zip holding the current name is swapped over the other-dev.app on disk, never beside it", async () => {
      const p = withTwo({ files: { [`/scratch/unpacked/${DEV_APP}/Contents/Info.plist`]: "" }, dirs: { "/Applications/other-dev.app": ["Contents"] }, exec: shaOk });
      const { s, swaps } = swapSeams(p);
      expect(await installDevAppFromRelease(s as never, chosen)).toEqual({ swapped: true, relaunchedPid: null });
      expect(swaps).toContain(`ditto /scratch/unpacked/${DEV_APP} /Applications/other-dev.app`);
      expect(swaps.some((c) => c.endsWith(` /Applications/${DEV_APP}`))).toBe(false);
      expect(p.calls.exec.some((a) => a[0] === "ditto" && a[2] === `/Applications/${DEV_APP}`)).toBe(false);
    });
    test("the swap finds and stops the running app under the same brand that picked the bundle", async () => {
      const p = withTwo({ files: { [`/scratch/unpacked/${DEV_APP}/Contents/Info.plist`]: "" }, dirs: { "/Applications/other-dev.app": ["Contents"] }, exec: shaOk });
      const { s, swaps } = swapSeams(p);
      await installDevAppFromRelease(s as never, chosen);
      const pgreps = swaps.filter((c) => c.startsWith("pgrep"));
      expect(pgreps.length).toBeGreaterThan(0);
      for (const c of pgreps) expect(c).toContain("other-dev");
    });
    test("a zip holding both names installs other-dev.app", async () => {
      const p = withTwo({ files: { "/scratch/unpacked/other-dev.app/Contents/Info.plist": "", [`/scratch/unpacked/${DEV_APP}/Contents/Info.plist`]: "" }, exec: shaOk });
      const { s } = swapSeams(p);
      await installDevAppFromRelease(s as never, chosen);
      expect(p.calls.exec).toContainEqual(["ditto", "/scratch/unpacked/other-dev.app", `/Applications/${DEV_APP}`]);
    });
  });

  test("a zip holding neither name is incomplete", async () => {
    const p = fakeProbes({ files: { "/scratch/unpacked/other.app/Contents/Info.plist": "" }, exec: shaOk });
    const { s } = swapSeams(p);
    await expect(installDevAppFromRelease(s as never, chosen)).rejects.toMatchObject({ code: "dev-zip-unpack" });
  });
  test("a failed swap is dev-app-swap", async () => {
    const p = fakeProbes({ files: { [`/scratch/unpacked/${DEV_APP}/Contents/Info.plist`]: "" }, dirs: { [`/Applications/${DEV_APP}`]: ["Contents"] }, exec: shaOk });
    const { s } = swapSeams(p, `mv /Applications/${DEV_APP}`);
    await expect(installDevAppFromRelease(s as never, chosen)).rejects.toMatchObject({ code: "dev-app-swap" });
  });
  test("a failed fresh copy names no path and keeps ditto's output in the log", async () => {
    const p = fakeProbes({
      files: { [`/scratch/unpacked/${DEV_APP}/Contents/Info.plist`]: "" },
      exec: (argv) => (argv[0] === "ditto" && argv[2] === `/Applications/${DEV_APP}` ? { code: 1, stdout: "", stderr: "ditto: Permission denied" } : shaOk(argv)),
    });
    const { s } = swapSeams(p);
    await expect(installDevAppFromRelease(s as never, chosen)).rejects.toMatchObject({
      code: "dev-app-swap",
      message: "Copying the dev app into Applications failed",
      log: "ditto: Permission denied",
    });
  });
  test("an archive without a bundle Info.plist is rejected before anything is copied or swapped", async () => {
    const p = fakeProbes({ dirs: { [`/Applications/${DEV_APP}`]: ["Contents"] }, exec: shaOk });
    const { s, swaps } = swapSeams(p);
    await expect(installDevAppFromRelease(s as never, chosen)).rejects.toMatchObject({ code: "dev-zip-unpack" });
    expect(p.calls.exec).not.toContainEqual(directCopy);
    expect(swaps).toEqual([]);
  });
  test("not installed: unpacks and copies straight into /Applications without a swap", async () => {
    const p = fakeProbes({ files: { [`/scratch/unpacked/${DEV_APP}/Contents/Info.plist`]: "" }, exec: (argv) => (argv[0] === "shasum" ? { code: 0, stdout: "good  x\n", stderr: "" } : { code: 0, stdout: "", stderr: "" }) });
    const s = { probes: p, swap: { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }), sleep: async () => {} }, download: async () => {}, scratchDir: () => "/scratch" };
    const r = await installDevAppFromRelease(s as never, chosen);
    expect(r).toEqual({ swapped: false, relaunchedPid: null });
    expect(p.calls.exec).toContainEqual(["ditto", "-x", "-k", "/scratch/mattstack-dev-2.22.0.zip", "/scratch/unpacked"]);
    expect(p.calls.exec).toContainEqual(["ditto", `/scratch/unpacked/${DEV_APP}`, `/Applications/${DEV_APP}`]);
  });
});
