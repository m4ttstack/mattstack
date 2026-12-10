import { join } from "path";
import { UserActionableError } from "../errors.ts";
import { shellQuote } from "../herdr-launch.ts";
import { openDevApp } from "../release/app-swap.ts";
import { devTrayAppPath, trayAppPath } from "../rt-paths.ts";
import { REGISTERED_APPS } from "../release/update-machine.ts";
import { expandHome } from "../setup/repo-root.ts";
import type { ChosenDevRelease, DevSeams, StageEnding, StageRunner } from "./seams.ts";
import { buildRtUi, ensureDevApp, ensureTools, findDevRelease, isMattstackRemote, requireGh, toolchainEnv } from "./stages.ts";
import { readPins } from "./tools.ts";
import { brand } from "../../packages/brand/src/index.ts";

export type DevSetupResult = { kind: "already"; clone: string } | { kind: "done"; clone: string; stages: StageEnding[] };

const CLONE_URL = `https://github.com/${brand.repoSlug}.git`;
const SWITCH_WAIT_S = 90;
const DECK_WAIT_S = 60;

function devApp(s: DevSeams): string {
  return devTrayAppPath(s.probes.exists, s.probes.brand);
}

function devDeck(s: DevSeams): string {
  return `${devApp(s)}/Contents/Helpers/deck`;
}

function clonePath(s: DevSeams): string {
  const root = s.repoRoot();
  if (!root) {
    throw new UserActionableError("dev-no-repo-root", "This Mac has no repo folder chosen yet", {}, { why: `rt clones ${brand.repo.name} into it.`, next: "rt setup repo-root set <folder>" });
  }
  return join(expandHome(s.probes, root), brand.repo.name);
}

/** "unknown": git itself did not run (no Command Line Tools), so the folder is checked again once the tools stage has passed. */
type CloneFolder = "missing" | "empty" | "ours" | "other" | "unknown";

async function cloneFolder(s: DevSeams, dir: string): Promise<CloneFolder> {
  if (!s.probes.exists(dir)) return "missing";
  if (s.probes.readDir(dir).length === 0) return "empty";
  const r = await s.probes.exec(["git", "-C", dir, "remote", "get-url", "origin"], { timeoutMs: 5000 });
  if (r.code === 0) return isMattstackRemote(r.stdout, s.probes.brand) ? "ours" : "other";
  const git = await s.probes.exec(["git", "--version"], { timeoutMs: 5000 });
  return git.code === 0 ? "other" : "unknown";
}

function clonePathTaken(dir: string): UserActionableError {
  return new UserActionableError(
    "dev-clone-path-taken",
    `Your repo folder already has a ${brand.repo.name} folder that is not a clone of ${brand.repo.name}`,
    { path: dir },
    { why: "Move it aside, then run this again.", next: `mv ${shellQuote(dir)} ${shellQuote(`${dir}-old`)}` },
  );
}

export async function runDevSetup(s: DevSeams, stage: StageRunner): Promise<DevSetupResult> {
  const p = s.probes;
  const stored = s.storedSourcePath();
  // A stored clone with no cli.ts was moved or deleted; `rt dev update` sends that Mac here to set it up again.
  if (s.flavor === "dev" && s.devWrapperOwnsRt() && stored && p.exists(join(stored, "cli.ts"))) return { kind: "already", clone: stored };

  const dir = clonePath(s);
  let folder = await cloneFolder(s, dir);
  if (folder === "other") throw clonePathTaken(dir);
  const pins = await readPins(p, folder === "ours" ? dir : null);

  const stages: StageEnding[] = [];
  let bunPath = "";
  let goPath = "";
  let chosen: ChosenDevRelease | undefined;

  stages.push(
    await stage("Check your tools", async (io) => {
      const t = await ensureTools(s, pins, io);
      bunPath = t.bunPath;
      goPath = t.goPath;
      return t.ending;
    }),
  );
  if (folder === "unknown") {
    folder = await cloneFolder(s, dir);
    if (folder === "other" || folder === "unknown") throw clonePathTaken(dir);
  }

  stages.push(
    await stage(`Check you can push to ${brand.repo.name}`, async (io) => {
      const gh = requireGh(s);
      let auth = await p.exec([...gh, "auth", "status"], { timeoutMs: 15_000 });
      if (auth.code !== 0 && s.interactive) {
        auth = await io.pause(async () => {
          if (!(await s.confirm("You're not logged in to GitHub. Log in now?"))) return auth;
          await p.exec([...gh, "auth", "login", "--git-protocol", "https", "--web"], { inherit: true, timeoutMs: 600_000 });
          await p.exec([...gh, "auth", "setup-git"], { timeoutMs: 15_000 });
          return p.exec([...gh, "auth", "status"], { timeoutMs: 15_000 });
        });
      }
      if (auth.code !== 0) {
        throw new UserActionableError("dev-gh-login", "You're not logged in to GitHub", {}, { why: "Pushing your branches needs it.", next: `${gh.join(" ")} auth login` });
      }
      const push = await p.exec([...gh, "api", `repos/${brand.repoSlug}`, "--jq", ".permissions.push"], { timeoutMs: 15_000 });
      const answer = push.stdout.trim();
      if (push.code === 0 && answer === "false") {
        throw new UserActionableError("dev-no-push-access", `You can't push to ${brand.repo.name} yet`, {}, { why: `Ask the ${brand.displayName} maintainers to add you as a collaborator.` });
      }
      if (push.code !== 0 || answer !== "true") {
        throw new UserActionableError("dev-access-unreadable", `rt could not check your access to ${brand.repo.name}`, {}, { why: "GitHub did not answer.", log: push.stderr || push.stdout, next: "rt dev setup" });
      }
      return { status: "done", title: `You can push to ${brand.repo.name}` };
    }),
  );

  stages.push(
    await stage("Find the dev app", async () => {
      chosen = await findDevRelease(s);
      return { status: "done", title: `Found the dev app ${chosen.release.version}` };
    }),
  );

  stages.push(
    await stage(`Clone ${brand.repo.name}`, async (io) => {
      if (folder === "ours") return { status: "skipped", title: "Using your clone", hint: dir };
      io.sub(`Cloning into ${dir}`);
      const r = await p.exec(["git", "clone", CLONE_URL, dir], { timeoutMs: 30 * 60_000 });
      if (r.code !== 0) throw new UserActionableError("dev-clone-failed", `Cloning ${brand.repo.name} failed`, {}, { log: r.stderr || r.stdout });
      return { status: "done", title: `Cloned ${brand.repo.name}`, hint: dir };
    }),
  );

  stages.push(
    await stage("Build your clone", async (io) => {
      io.sub("Installing packages");
      const install = await p.exec([bunPath, "install"], { cwd: dir, env: toolchainEnv(s, { bunPath, goPath }), timeoutMs: 30 * 60_000 });
      if (install.code !== 0) throw new UserActionableError("dev-build-failed", "Installing packages in your clone failed", {}, { log: install.stderr || install.stdout });
      io.sub("Building rt's terminal helper");
      await buildRtUi(s, dir, { bunPath, goPath });
      return { status: "done", title: "Built your clone" };
    }),
  );

  stages.push(
    await stage("Point rt at your clone", async () => {
      if (stored === dir) return { status: "skipped", title: "rt already runs your clone" };
      s.saveSourcePath(dir, bunPath);
      return { status: "done", title: "rt will run your clone", hint: dir };
    }),
  );

  stages.push(await stage("Install the dev app", (io) => ensureDevApp(s, io, "setup", chosen)));

  stages.push(
    await stage("Switch to the dev app", async () => {
      if (s.devWrapperOwnsRt()) return { status: "skipped", title: "The dev app already runs this Mac" };
      const open = await p.exec(openDevApp(devApp(s)), { timeoutMs: 30_000 });
      if (open.code !== 0) throw new UserActionableError("dev-switch-failed", "The dev app did not open", {}, { log: open.stderr || open.stdout, next: "rt dev setup" });
      for (let i = 0; i < SWITCH_WAIT_S; i++) {
        if (s.devWrapperOwnsRt()) return { status: "done", title: "Switched to the dev app" };
        await s.swap.sleep(1000);
      }
      throw new UserActionableError(
        "dev-switch-timeout",
        "The dev app did not take over this Mac",
        {},
        { why: `The regular ${brand.displayName} app may still be running this Mac. Opening it switches you back.`, next: `open "${trayAppPath(p.exists, p.brand)}"` },
      );
    }),
  );

  stages.push(
    await stage("Serve the apps from your clone", async (io) => {
      await registerApps(s, dir, io);
      return { status: "done", title: "The apps run from your clone" };
    }),
  );

  return { kind: "done", clone: dir, stages };
}

/** Shared with `rt dev update`, which re-runs it: a setup that stopped after the switch resumes there, since setup itself now answers "already". Waits for the dev deck first, since the dev app may have just been (re)opened. */
export async function registerApps(s: DevSeams, dir: string, io: { sub(text: string): void }): Promise<void> {
  let answered = false;
  for (let i = 0; i < DECK_WAIT_S && !answered; i++) {
    answered = (await s.probes.exec([devDeck(s), "list"], { timeoutMs: 10_000 })).code === 0;
    if (!answered) await s.swap.sleep(1000);
  }
  if (!answered) throw new UserActionableError("dev-deck-silent", "The dev app's deck did not answer", {}, { next: "rt dev update" });
  for (const app of REGISTERED_APPS) {
    io.sub(`Registering ${app}`);
    let r = await registerOnce(s, dir, app);
    for (let i = 1; i < REGISTER_TRIES && r.code !== 0 && DROPPED_CONNECTION.test(`${r.stderr}${r.stdout}`); i++) {
      await s.swap.sleep(REGISTER_RETRY_PAUSE_MS);
      r = await registerOnce(s, dir, app);
    }
    if (r.code !== 0) throw new UserActionableError("dev-register-failed", `deck could not serve ${app} from your clone`, {}, { log: r.stderr || r.stdout, next: "rt dev update" });
  }
}

/** Deck answers `list` before it has finished settling, then may drop the next connection. */
const DROPPED_CONNECTION = /ECONNRESET|ECONNREFUSED/;
const REGISTER_TRIES = 4;
const REGISTER_RETRY_PAUSE_MS = 2000;

function registerOnce(s: DevSeams, dir: string, app: string) {
  return s.probes.exec([devDeck(s), "register", "--dir", `${dir}/apps/${app}`], { timeoutMs: 120_000 });
}
