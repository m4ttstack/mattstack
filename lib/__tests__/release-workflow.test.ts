// lib/__tests__/release-workflow.test.ts
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { parse } from "yaml";
import { childEnv } from "../subprocess.ts";

const wf = parse(readFileSync(join(import.meta.dir, "..", "..", ".github", "workflows", "release.yml"), "utf8"));
// A step with neither name nor uses (a bare run: step) carries nothing to
// pin against; dropping it keeps every other step's relative order intact.
const stepNames = (job: string): string[] =>
  wf.jobs[job].steps.map((s: any) => s.name ?? s.uses).filter((n: string | undefined): n is string => n !== undefined);
const names = stepNames("release");
// findIndex returns -1 for an absent step, and -1 satisfies every
// toBeLessThan — assert presence before the caller compares order.
const idx = (n: string) => {
  const i = names.findIndex((s) => s.startsWith(n));
  expect(i).toBeGreaterThanOrEqual(0);
  return i;
};

describe("release.yml", () => {
  test("triggers on v* tags and manual dispatch; two jobs, arch-pinned, the signing key stays out of build-apps", () => {
    expect(wf.on.push.tags).toEqual(["v*"]);
    expect(wf.on).toHaveProperty("workflow_dispatch");
    expect(Object.keys(wf.jobs)).toEqual(["build-apps", "release"]);
    expect(wf.jobs.release["runs-on"]).toBe("macos-15");
    expect(wf.jobs.release.needs).toBe("build-apps");
    expect(wf.jobs["build-apps"].permissions).toEqual({ contents: "read" });
    const buildAppsCheckout = wf.jobs["build-apps"].steps.find((s: any) => String(s.uses ?? "").startsWith("actions/checkout"));
    expect(buildAppsCheckout.with["persist-credentials"]).toBe(false);
    expect(wf.jobs["build-apps"].steps.some((s: any) => /certificate/i.test(s.name ?? ""))).toBe(false);
  });
  test("one universal app: every binary built for both chips and merged, no per-chip tarballs", () => {
    const step = (job: string, n: string) => wf.jobs[job].steps.find((s: any) => (s.name ?? "").startsWith(n));
    expect(JSON.stringify(wf)).not.toContain("tar.gz");
    expect(step("build-apps", "Build the tree rows (arm64)").run).toContain("--arch arm64");
    expect(step("build-apps", "Build the tree rows (x86_64)").run).toContain("--arch x86_64");
    expect(step("release", "Compile rt").run).toContain("lipo -create dist/rt-arm64 dist/rt-x64 -output dist/rt");
    expect(step("release", "Build rt-ui").run).toContain("lipo -create");
    expect(step("release", "Fetch bundled dependencies").run).toContain("fetch-deps.sh x86_64");
    expect(idx("Land the tree rows")).toBeLessThan(idx("Merge the two slices"));
    expect(idx("Merge the two slices")).toBeLessThan(idx("Build the app bundle"));
    expect(step("release", "Build the app bundle").env.RT_DEPS_ARCH).toBe("universal");
    expect(step("release", "Assert the bundle contract").run).toContain("--universal");
  });
  test("the train is ordered: compile → deps → land tree rows → build → contract → version assert → notarize app → zip → clean-room → dmg → notarize dmg → appcast → checksums → release", () => {
    expect(idx("Compile rt")).toBeLessThan(idx("Fetch bundled dependencies"));
    expect(idx("Fetch bundled dependencies")).toBeLessThan(idx("Land the tree rows"));
    expect(idx("Land the tree rows")).toBeLessThan(idx("Build the app bundle"));
    expect(idx("Build the app bundle")).toBeLessThan(idx("Assert the bundle contract"));
    expect(idx("Assert the bundle contract")).toBeLessThan(idx("Assert tag matches the stamped version"));
    expect(idx("Assert tag matches the stamped version")).toBeLessThan(idx("Notarize and staple the app"));
    expect(idx("Notarize and staple the app")).toBeLessThan(idx("Make zip"));
    expect(idx("Make zip")).toBeLessThan(idx("Clean-room install + verify"));
    expect(idx("Clean-room install + verify")).toBeLessThan(idx("Make dmg"));
    expect(idx("Make dmg")).toBeLessThan(idx("Notarize and staple the dmg"));
    expect(idx("Notarize and staple the dmg")).toBeLessThan(idx("Appcast"));
    expect(idx("Appcast")).toBeLessThan(idx("Checksums"));
    expect(idx("Checksums")).toBeLessThan(idx("Assert release assets are complete"));
    expect(idx("Assert release assets are complete")).toBeLessThan(idx("Create Release"));
  });
  test("the clean-room gate runs inline, before dmg/notarize/appcast/publish, on every trigger (no if:)", () => {
    const step = wf.jobs.release.steps.find((s: any) => s.name === "Clean-room install + verify");
    expect(step.run).toContain("scripts/e2e-cleanroom.sh");
    expect(step.if).toBeUndefined();
    expect(JSON.stringify(wf.jobs.release)).not.toContain("brew install");
  });
  test("Appcast is not gated on publish — dry runs rehearse it too", () => {
    const step = wf.jobs.release.steps.find((s: any) => (s.name ?? "").startsWith("Appcast"));
    expect(step.if).toBeUndefined();
  });
  test("dispatch runs stamp a clean semver above the latest release, never the run-numbered tag, into RT_VERSION", () => {
    const build = wf.jobs.release.steps.find((s: any) => s.name === "Build the app bundle");
    expect(build.env.RT_VERSION).toBe("${{ steps.meta.outputs.version }}");
    const meta = wf.jobs.release.steps.find((s: any) => s.name === "Release metadata");
    // A v0.0.0-ci rehearsal sorts below a real appcast item and generate_appcast
    // then writes no enclosure for it: the synthetic version patch-bumps the
    // latest published release instead, and reads it with the run's own token.
    expect(meta.run).toContain("releases/latest");
    expect(meta.run).toMatch(/VERSION="\$\{MAJ:-0\}\.\$\{MIN:-0\}\.\$\(\( \$\{PAT%%-\*\} \+ 1 \)\)"/);
    expect(meta.run).not.toContain('VERSION="0.0.0"');
    expect(meta.env.GH_TOKEN).toBe("${{ github.token }}");
    expect(meta.run).toContain('ARTIFACT_VERSION="${VERSION}-ci${GITHUB_RUN_NUMBER}"');
  });
  test("Checksums uses nullglob + working-directory: out, and never fails on an absent class", () => {
    const step = wf.jobs.release.steps.find((s: any) => s.name === "Checksums");
    expect(step["working-directory"]).toBe("out");
    expect(step.run).toContain("shopt -s nullglob");
    expect(step.run).not.toContain("cat out/SHA256SUMS");
  });
  test("the tag/version consistency assert exists and is skipped on dispatch", () => {
    const step = wf.jobs.release.steps.find((s: any) => s.name === "Assert tag matches the stamped version");
    expect(step.if).toBe("steps.meta.outputs.publish == 'true'");
    expect(step.run).toContain("CFBundleShortVersionString");
    expect(step.run).toContain("dist/rt --version");
  });
  test("RT_VSIX resolution is asserted, not silently empty", () => {
    const step = wf.jobs.release.steps.find((s: any) => s.name === "Build extension");
    expect(step.shell).toBe("bash");
    expect(step.run).toContain("no .vsix produced");
  });
  test("the extension bundle must load in node before its VSIX ships", () => {
    const step = wf.jobs.release.steps.find((s: any) => s.name === "Build extension");
    const lines = (step.run as string).split("\n").map((l) => l.trim());
    const pkg = lines.indexOf("bun run package");
    const smoke = lines.indexOf("node scripts/load-smoke.mjs");
    expect(pkg).toBeGreaterThanOrEqual(0);
    expect(smoke).toBeGreaterThan(pkg);
  });
  test("the skill-blocks extension is packaged, smoke-loaded and exported beside rt-context", () => {
    const step = wf.jobs.release.steps.find((s: any) => s.name === "Build extension");
    const lines = (step.run as string).split("\n").map((l) => l.trim());
    const cd = lines.findIndex((l) => l.includes("extensions/vscode/skill-blocks"));
    expect(cd).toBeGreaterThanOrEqual(0);
    const pkg = lines.indexOf("bun run package", cd);
    const smoke = lines.indexOf("node scripts/load-smoke.mjs", cd);
    expect(pkg).toBeGreaterThan(cd);
    expect(smoke).toBeGreaterThan(pkg);
    expect(step.run).toContain('echo "RT_SKILL_BLOCKS_VSIX=$RT_SKILL_BLOCKS_VSIX" >> "$GITHUB_ENV"');
    expect(step.run).toContain("no skill-blocks .vsix produced");
  });
  test("build.sh copies the skill-blocks vsix into the bundle's Resources", () => {
    const build = readFileSync(join(import.meta.dir, "..", "..", "rt-tray", "build.sh"), "utf8");
    expect(build).toContain('cp "$RT_SKILL_BLOCKS_VSIX" "$CONTENTS/Resources/skill-blocks.vsix"');
    expect(build).toMatch(/^# Env:.*RT_SKILL_BLOCKS_VSIX/m);
  });
  test("release assets are asserted present before Create Release, which stays lenient on deltas", () => {
    const guard = wf.jobs.release.steps.find((s: any) => s.name === "Assert release assets are complete");
    expect(guard.if).toBe("steps.meta.outputs.publish == 'true'");
    const step = wf.jobs.release.steps.find((s: any) => s.name === "Create Release");
    expect(step.with.fail_on_unmatched_files).toBe(false);
    expect(step.with.files).toContain("out/${{ env.BUNDLE_NAME }}-*.dmg");
    expect(step.with.files).toContain("out/${{ env.BUNDLE_NAME }}-*.zip");
    expect(step.with.files).toContain("out/appcast.xml");
    expect(step.with.files).toContain("out/*.delta");
  });
  test("the bundle and asset names come from the brand, read right after dependencies install", () => {
    const steps = wf.jobs.release.steps;
    const read = steps.findIndex((s: any) => s.name === "Read the brand");
    expect(read).toBe(steps.findIndex((s: any) => s.name === "Install dependencies") + 1);
    expect(steps[read].run).toContain("bun scripts/brand.ts get name");
    const text = readFileSync(join(import.meta.dir, "..", "..", ".github", "workflows", "release.yml"), "utf8");
    expect(text).not.toContain("rt-tray/mattstack.app");
    expect(text).not.toContain("out/mattstack-");
  });
  test("the brand read fails the step, and writes nothing, when the name cannot be read", () => {
    const step = wf.jobs.release.steps.find((s: any) => s.name === "Read the brand");
    const dir = mkdtempSync(join(tmpdir(), "brand-read-"));
    writeFileSync(join(dir, "bun"), "#!/bin/bash\nexit 1\n");
    chmodSync(join(dir, "bun"), 0o755);
    const envFile = join(dir, "github-env");
    writeFileSync(envFile, "");
    const r = Bun.spawnSync(["bash", "-e", "-c", step.run], {
      env: { ...childEnv(), PATH: `${dir}:/usr/bin:/bin`, GITHUB_ENV: envFile },
    });
    expect(r.exitCode).not.toBe(0);
    expect(readFileSync(envFile, "utf8")).toBe("");
  });
  test("the decoded p12 is cleaned up via trap, not a trailing rm that -e can skip", () => {
    const step = wf.jobs.release.steps.find((s: any) => s.name === "Import Developer ID certificate");
    expect(step.run).toContain("trap 'rm -f \"$CERT_PATH\"' EXIT");
  });
  test("permissions are job-scoped (not workflow-wide), concurrency is keyed on the ref, and install is frozen", () => {
    expect(wf.permissions).toBeUndefined();
    expect(wf.jobs.release.permissions).toEqual({ contents: "write" });
    expect(wf.concurrency.group).toBe("release-${{ github.ref }}");
    const install = wf.jobs.release.steps.find((s: any) => s.name === "Install dependencies");
    expect(install.run).toContain("--frozen-lockfile");
  });
  test("the release job's install skips third-party lifecycle scripts; build-apps still runs them", () => {
    const install = wf.jobs.release.steps.find((s: any) => s.name === "Install dependencies");
    expect(install.run).toContain("bun install --frozen-lockfile --ignore-scripts");
    expect(install.run).toContain("bun run postinstall");
    const buildAppsInstall = wf.jobs["build-apps"].steps.find((s: any) => s.run === "bun install --frozen-lockfile");
    expect(buildAppsInstall).toBeDefined();
  });
  test("no RT_SANDBOX_PRESIGN escape hatch in CI", () => {
    expect(JSON.stringify(wf)).not.toContain("RT_SANDBOX_PRESIGN");
  });
  test("bun is pinned to the deps.lock version", () => {
    const lock = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "rt-tray", "deps.lock"), "utf8"));
    const bun = lock.tools.find((t: any) => t.name === "bun").version;
    const setup = wf.jobs.release.steps.find((s: any) => String(s.uses ?? "").startsWith("oven-sh/setup-bun"));
    expect(setup.with["bun-version"]).toBe(bun);
  });
});
