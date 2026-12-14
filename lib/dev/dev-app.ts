import { join } from "path";
import { UserActionableError } from "../errors.ts";
import { swapDevApp, type AppSwapSeams } from "../release/app-swap.ts";
import { devTrayAppPath, installedTrayAppPath, trayBundleNames } from "../rt-paths.ts";
import type { Probes } from "../setup/probes.ts";
import { brand, type Brand } from "../../packages/brand/src/index.ts";

export const DEV_RELEASE_REPO = brand.repoSlug;

export interface DevRelease {
  tag: string;
  version: string;
  /** Under the product name the release shipped with, which can differ from this CLI's. */
  zipName: string;
  zipUrl: string;
  sumsUrl: string;
}

interface ApiRelease {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: { name?: string; browser_download_url?: string }[];
}

export function devReleaseCandidates(releasesJson: string, b: Brand = brand): DevRelease[] {
  let list: ApiRelease[];
  try {
    const parsed = JSON.parse(releasesJson);
    list = Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
  const out: DevRelease[] = [];
  for (const r of list) {
    if (r.draft || r.prerelease || typeof r.tag_name !== "string") continue;
    const version = r.tag_name.replace(/^v/, "");
    const names = b.allDevNames.map((n) => `${n}-${version}.zip`);
    const zip = names.map((name) => r.assets?.find((a) => a.name === name)).find((a) => a?.browser_download_url);
    const sums = r.assets?.find((a) => a.name === "SHA256SUMS");
    if (!zip?.name || !zip.browser_download_url || !sums?.browser_download_url) continue;
    out.push({ tag: r.tag_name, version, zipName: zip.name, zipUrl: zip.browser_download_url, sumsUrl: sums.browser_download_url });
  }
  return out;
}

export function expectedSha(sums: string, fileName: string): string | null {
  for (const line of sums.split("\n")) {
    const m = line.match(/^([0-9a-f]+)\s+\*?(.+)$/i);
    if (m && m[2]!.trim() === fileName) return m[1]!.toLowerCase();
  }
  return null;
}

export async function chooseDevRelease(p: Probes, candidates: DevRelease[]): Promise<{ release: DevRelease; sha: string } | null> {
  for (const release of candidates) {
    const sums = await p.fetch(release.sumsUrl, { timeoutMs: 15_000 });
    if (sums.status !== 200) continue;
    const sha = expectedSha(sums.body, release.zipName);
    if (sha) return { release, sha };
  }
  return null;
}

export async function listDevReleases(p: Probes, gh: string[]): Promise<DevRelease[]> {
  const r = await p.exec([...gh, "api", `repos/${DEV_RELEASE_REPO}/releases?per_page=20`], { timeoutMs: 30_000 });
  if (r.code !== 0) {
    throw new UserActionableError("dev-releases-unreadable", `rt could not list ${brand.displayName}'s releases`, {}, { why: "GitHub did not answer.", log: r.stderr || r.stdout });
  }
  return devReleaseCandidates(r.stdout, p.brand);
}

export interface InstalledDevApp {
  version: string;
  releaseBuild: boolean;
}

export async function readInstalledDevApp(
  p: Probes,
  appPath: string = devTrayAppPath(p.exists, p.brand),
): Promise<InstalledDevApp | null> {
  const plist = join(appPath, "Contents", "Info.plist");
  if (!p.exists(plist)) return null;
  const read = (key: string) => p.exec(["plutil", "-extract", key, "raw", "-o", "-", plist], { timeoutMs: 5000 });
  const version = await read("CFBundleShortVersionString");
  if (version.code !== 0) return null;
  const flag = await read("MSDevReleaseBuild");
  return { version: version.stdout.trim(), releaseBuild: flag.code === 0 && flag.stdout.trim() === "true" };
}

export interface DevAppInstallSeams {
  probes: Probes;
  swap: AppSwapSeams;
  download(url: string, dest: string): Promise<void>;
  scratchDir(): string;
}

export async function installDevAppFromRelease(
  s: DevAppInstallSeams,
  chosen: { release: DevRelease; sha: string },
): Promise<{ swapped: boolean; relaunchedPid: number | null }> {
  const p = s.probes;
  // One brand picks the bundle, its destination and the running app the swap stops.
  const b = p.brand ?? brand;
  const scratch = s.scratchDir();
  const zip = join(scratch, chosen.release.zipName);
  await s.download(chosen.release.zipUrl, zip);

  const sum = await p.exec(["shasum", "-a", "256", zip], { timeoutMs: 60_000 });
  const actual = sum.stdout.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (sum.code !== 0 || actual !== chosen.sha) {
    throw new UserActionableError(
      "dev-zip-checksum",
      "The downloaded dev app does not match its release checksum",
      {},
      {
        why: "rt did not install it. Try again; if it keeps happening, tell the maintainers.",
        log: `expected ${chosen.sha}, got ${actual || sum.stderr}`,
      },
    );
  }

  const unpacked = join(scratch, "unpacked");
  const unzip = await p.exec(["ditto", "-x", "-k", zip, unpacked], { timeoutMs: 120_000 });
  if (unzip.code !== 0) throw new UserActionableError("dev-zip-unpack", "rt could not unpack the dev app", {}, { log: unzip.stderr });
  const app = trayBundleNames("dev", b).map((name) => join(unpacked, name)).find((path) => p.exists(join(path, "Contents", "Info.plist")));
  if (!app) {
    throw new UserActionableError("dev-zip-unpack", "The downloaded dev app is incomplete", {}, { why: "rt did not install it. Tell the maintainers." });
  }

  // ditto onto an existing bundle merges into it, so anything already there,
  // readable or not, is swapped, over whichever name is on disk.
  const dest = installedTrayAppPath("dev", p.exists, b);
  if (!dest) {
    const copy = await p.exec(["ditto", app, `/Applications/${b.bundleName("dev")}`], { timeoutMs: 120_000 });
    if (copy.code !== 0) throw new UserActionableError("dev-app-swap", "Copying the dev app into Applications failed", {}, { log: copy.stderr || copy.stdout });
    return { swapped: false, relaunchedPid: null };
  }
  const swap = await swapDevApp({ ...s.swap, brand: b }, app, dest);
  if (!swap.ok) throw new UserActionableError("dev-app-swap", "rt could not swap in the new dev app", {}, { log: swap.error });
  return { swapped: true, relaunchedPid: swap.pid };
}
