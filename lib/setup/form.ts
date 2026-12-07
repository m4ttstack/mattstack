/**
 * The fast-setup form: every question setup still needs a person to answer,
 * grouped the way the app's screens draw them, and which screen setup is on.
 * rt decides each row's state and action; the app only lays them out. The
 * macos, invite, restore and create sections read only what their screen needs; the
 * connect and tools sections are built from the full plan, which one call composes
 * at most once and shares between sections.
 */
import { approvalState, type ApprovalState } from "../team/approval.ts";
import { mayOfferTokenToHost } from "../team/forge-token.ts";
import { readTeamLocal, type TeamLocalRecord } from "../team/team-local.ts";
import { warn } from "../ui/warn.ts";
import { applyEventsPath } from "./apply-run.ts";
import { readLogin, FINISH_IN_BROWSER, type LoginSession, type LoginTool } from "./cli-login.ts";
import { applyStepAction, REPO_PLACE_ROW_PREFIX, type Action, type Plan, type Row } from "./contract.ts";
import { endsPanes } from "./expectations.ts";
import { FLOCK_TOOL } from "./flock-install.ts";
import { fancyUrlsState, type FancyUrls } from "./fancy-urls.ts";
import { createCapableGitHubToken, GITHUB_OAUTH_CLIENT_ID, readGitHubSignIn, readStoredGitHubToken, type GitHubSignIn } from "./github-signin.ts";
import { homeOrigin, isRestorableOrigin } from "./home-remote.ts";
import { isValidHostname } from "./host-validate.ts";
import { integrationDef } from "./integrations.ts";
import { readIntent, type SetupIntent } from "./intent.ts";
import { fetchPermissions, permissionRows, type PermissionsReply } from "./permissions.ts";
import { composePlan, enrichSnapshotForge } from "./plan.ts";
import { FAST_BROWSER, readPrepare, type PrepareRecord } from "./prepare-record.ts";
import type { Probes } from "./probes.ts";
import { configuredRepoRoots } from "./repo-placement.ts";
import { checkRepoRoot, detectCandidate, readStagedRepoRoot } from "./repo-root.ts";
import { readPackRequirements, type ToolRequirement } from "./requirements.ts";
import { STEP_PHASES } from "./run-phases.ts";
import { CLI_SESSION_INTEGRATIONS, signInTools } from "./sign-in-tools.ts";
import { confirmedGitlabHost } from "./gitlab-host.ts";
import { installHasRun, isSetupFinished, markSetupFinished, readSetupState, type HomeBackupChoice, type SetupRun, type SetupState } from "./state.ts";
import { probeUserSettingsReader, readTeamSnapshot, readUserIntegrationOverrides, type TeamSnapshot } from "./team-settings.ts";
import { TITLES, tokenCreateLink, tokenField, type ForgeRole } from "./token-create.ts";
import { readToolNotices, type ToolNotices } from "./tool-notices.ts";
import { connectHostSteps } from "./validators/access.ts";
import { accountRows, type SecretPresence } from "./validators/accounts.ts";
import { CLT_REINSTALL_STEPS } from "./git-floor.ts";
import { macRows } from "./validators/mac.ts";
import { PLACE_REPO_LABELS } from "./validators/repos.ts";
import { CLAUDE_SIGNIN_ACTION, FAST_BROWSER_ADD_ACTION, dedupeTeamTools, teamToolManualSteps } from "./validators/tools.ts";
import { brand } from "../../packages/brand/src/index.ts";

export type FormSection = "macos" | "invite" | "restore" | "connect" | "this-mac" | "tools" | "create";
/** A whole read's sections. The create section needs a forge picked first, and a whole read adds tools only on its own stage. */
export const FORM_SECTIONS: readonly FormSection[] = ["macos", "invite", "restore", "connect", "this-mac"];
export const SECTION_READS: readonly FormSection[] = [...FORM_SECTIONS, "tools", "create"];

export type FormRowState = "done" | "todo" | "busy" | "waiting";
/**
 * `off`: a done row answered no (notifications turned off), so the app draws no green check.
 * `failed`: a tools row whose install failed, so the app draws the detail as the failure beside the buttons.
 */
export type FormRowTone = "off" | "failed";

export interface FormRow {
  id: string;
  title: string;
  subtext: string;
  state: FormRowState;
  /** Absent on a row that reads the plain way for its state. */
  tone?: FormRowTone;
  detail: string;
  action: Action | null;
  /** Drawn after `action`. An app older than the field draws `action` alone. */
  secondary?: Action;
  /** The line the app shows while this row's action runs. */
  waiting: string | null;
  /** Re-read the form unprompted while this row is waiting or busy: its answer lands outside the app. */
  watch: boolean;
  /** Never holds Continue. */
  optional: boolean;
}

export type FormStage = "macos" | "path" | "invite" | "waiting" | "connect" | "this-mac" | "tools" | "running" | "paused" | "ready";
export type FormPath = "join" | "create" | "solo" | "restore";

export interface FormPaused {
  step: string;
  title: string;
  detail: string;
  remedy: string | null;
  /** The failed step's last lines from the events file, so Show log has them after a relaunch. */
  log: string[];
  /** Open Login Items, beside Retry, while macOS holds the background item. */
  action: Action | null;
}

export interface SetupForm {
  path: FormPath | null;
  team: { slug: string; name: string; invitedBy: string | null } | null;
  stage: FormStage | null;
  sections: { macos?: FormRow[]; invite?: FormRow[]; restore?: FormRow[]; connect?: FormRow[]; thisMac?: FormRow[]; tools?: FormRow[]; create?: FormRow[] };
  /** The tools screen's head: set when tools is the stage or the section asked for. */
  tools?: { heading: string; allDone: boolean };
  continueReady: boolean;
  /** The connect footer's note beside Continue. */
  continueNote: string;
  startReady: boolean;
  /** The this-mac footer's button and the note beside it. */
  start: { label: string; note: string };
  paused: FormPaused | null;
  home: { label: string; url: string };
  /** Only on a whole read whose plan holds the `org.requirements` row. Decides nothing: no stage, button or Finish reads it. */
  orgNotice?: { title: string; detail: string };
}

type Forge = "github" | "gitlab";

function reviews(forge: Forge): string {
  return forge === "gitlab" ? "MRs" : "PRs";
}

export const FORM_COPY = {
  installing: "Installing…",
  macos: {
    title: "Three things from macOS",
    fda: { title: "Full Disk Access", subtext: "Reads your repos and Chrome's profile" },
    notifications: { title: "Notifications", subtext: "Tells you when setup is done" },
    fancyUrls: { title: "Fancy URLs", subtext: `Grant ${brand.displayName} apps permission to use .mattstack` },
    openSettings: "Open settings",
    allow: "Allow",
    adminWaiting: "Waiting for your admin password in the macOS dialog…",
    granted: "Granted",
    allowed: "Allowed",
    turnedOff: "Turned off",
    notAsked: "Not asked yet",
    notGranted: "Not granted",
    trayDown: `Not checked: ${brand.bundleName("prod")} is not running`,
  },
  clt: {
    title: "Git tools",
    subtext: "Gives setup git and Apple's build tools",
    installing: "Installing Command Line Tools…",
    install: "Install",
    update: "Update",
    reinstallSteps: "Show steps…",
    notInstalled: "Not installed yet",
  },
  invite: {
    title: "Paste your invite",
    invitedBy: (team: string, admin: string) => `${team}, invited by ${admin}`,
    createToken: "Create token",
    tokenSubtext: (forge: Forge) => `Lets ${brand.displayName} reach the team's repo and open ${reviews(forge)}`,
    connect: "Connect",
    connectedAs: (login: string) => `Connected as ${login}`,
    connected: "Connected",
    confirmHost: (forge: { provider: Forge; host: string }) => `Connect ${isValidHostname(forge.host) ? forge.host : `your team's ${TITLES[forge.provider]}`} from the terminal first`,
    join: "Join",
  },
  connect: {
    title: "You're in. Connect your accounts",
    subtitle: "One click each. Most open in your browser",
    connectedFromInvite: (login: string) => `Connected as ${login} from your invite`,
    soloForge: `Optional. Lets ${brand.displayName} open PRs`,
    soloGitlab: `Optional. Lets ${brand.displayName} open MRs`,
    soloFastBrowser: "Optional. Lets agents drive your real Chrome",
    soloGitlabHint: "On your own GitLab server? Connect from a terminal with rt setup gitlab connect --host <host>",
    slackApp: { title: "Slack app", subtext: "Lets your team connect Slack. One owner makes it once" },
    slack: { title: "Slack", label: "Connect Slack", subtext: (forge: Forge) => `Lets ${brand.displayName} track and post ${reviews(forge)} in Slack`, waiting: "Waiting for Slack…" },
    connected: "Connected",
    claude: { title: "Claude", label: "Sign in to Claude", subtext: "You know, to do agentic stuff.", pasteCode: "Sign in", codeField: "Paste the code from your browser" },
    teamTool: { label: "Sign in", subtext: "For running your dev servers", code: (code: string) => `Your code is ${code}. Confirm it in your browser`, openAgain: "Open again" },
    linear: { title: "Linear", label: "Create token", subtext: `So ${brand.displayName} can read and write Linear tickets` },
    fastBrowser: { title: "Fast Browser", label: "Add to Chrome", subtext: "Lets agents drive your real Chrome", waiting: "Waiting for Chrome…", done: "Added", getChrome: "Get Chrome" },
    footer: "Continue unlocks once each one is connected",
    soloFooter: "Anything marked Optional can wait",
    continue: "Continue",
  },
  restore: {
    github: { title: "GitHub", subtext: "Only for a private backup on GitHub", signedIn: "Signed in", signInAgain: "Sign in again" },
  },
  thisMac: {
    title: "Last bit: this Mac",
    subtitle: (team: string) => `Where ${team}'s repos and your settings live`,
    repos: {
      title: "Repos go in",
      current: "Current checkout",
      locate: PLACE_REPO_LABELS.checkout,
      locateAgain: PLACE_REPO_LABELS.checkoutAgain,
      fresh: "New checkout",
      choose: PLACE_REPO_LABELS.clone,
      change: "Change",
      board: "The board starts here",
      root: "Where new clones go",
    },
    settings: {
      title: "Your settings",
      soloTitle: "Back up home",
      local: "Store on your Mac",
      remote: "Store in a GitHub repo",
      localDetail: "Your settings won't be backed up",
      remoteDetail: "Private. A new Mac restores from it",
      subtext: `${brand.displayName} keeps your settings in one folder. A private remote copy lets you restore them on a new Mac`,
      change: "Change",
    },
    remote: {
      title: "Remote repo",
      subtext: "Where the private copy lives",
      use: "Use this repo",
      field: "Repo URL",
      hint: "git@github.com:janedoe/mattstack-home.git",
      create: "Create a private GitHub repo",
      creates: "rt creates it as a private repo when setup runs",
      signIn: "Sign in to GitHub",
      signInSubtext: "Opens your browser once. rt then makes a private repo for you",
      expired: "That code expired. Sign in again",
      declined: "GitHub sign-in was declined. Sign in again",
    },
    footer: "About 10 minutes once you start",
    soloFooter: "About 5 minutes once you start",
    start: "Set up this Mac",
    finish: "Finish setup",
    finishNote: "Complete the steps above first",
  },
  tools: {
    one: "One new tool for your team",
    many: (count: number) => `${count} new tools for your team`,
    allSet: "You're all set",
    retry: "Retry",
  },
  orgNotice: "Your org's setup file has an error. Ask an admin to fix it",
  home: {
    board: { label: "Open the board", url: "https://board.mattstack" },
    console: { label: "Open the console", url: "https://console.mattstack" },
  },
} as const;

export function homeApp(path: FormPath | null): { label: string; url: string } {
  return path === "solo" ? FORM_COPY.home.console : FORM_COPY.home.board;
}

type NotificationStatus = PermissionsReply["notifications"]["status"];

function fdaRow(permissions: Row[]): FormRow {
  const c = FORM_COPY.macos;
  const fda = permissions.find((r) => r.id === "perm.fda");
  const done = fda?.status === "ready";
  return {
    id: "perm.fda",
    ...c.fda,
    state: done ? "done" : "todo",
    detail: done ? c.granted : (fda?.detail ?? c.notGranted),
    action: done ? null : { type: "open-settings", label: c.openSettings, target: "fda" },
    waiting: null,
    watch: true,
    optional: false,
  };
}

function notificationsRow(status: NotificationStatus | null): FormRow {
  const c = FORM_COPY.macos;
  const base = { id: "perm.notifications", ...c.notifications, waiting: null, watch: false, optional: false };
  switch (status) {
    case "authorized":
    case "provisional":
      return { ...base, state: "done", detail: c.allowed, action: null };
    case "denied":
      return { ...base, state: "done", tone: "off", detail: c.turnedOff, action: { type: "open-settings", label: c.openSettings, target: "notifications" } };
    default:
      return {
        ...base,
        state: "todo",
        detail: status === null ? c.trayDown : c.notAsked,
        action: { type: "request-permission", label: c.allow, which: "notifications" },
      };
  }
}

function fancyUrlsRow(f: FancyUrls): FormRow {
  const c = FORM_COPY.macos;
  const done = f.state === "done";
  return {
    id: "mac.fancy-urls",
    ...c.fancyUrls,
    state: f.state,
    detail: f.detail,
    action: done ? null : applyStepAction(c.allow, "proxy.install"),
    waiting: c.adminWaiting,
    watch: true,
    optional: false,
  };
}

export function macosRows(i: { permissions: Row[]; notifications: NotificationStatus | null; fancyUrls: FancyUrls }): FormRow[] {
  return [fdaRow(i.permissions), notificationsRow(i.notifications), fancyUrlsRow(i.fancyUrls)];
}

async function macosSection(p: Probes, reply: PermissionsReply | null): Promise<FormRow[]> {
  return macosRows({ permissions: permissionRows(reply, null), notifications: reply?.notifications.status ?? null, fancyUrls: await fancyUrlsState(p) });
}

type MacosPrepare = (PrepareRecord & { running: boolean }) | null;

const CLT_TOOL = "apple-clt";

/** Leads every section whose button starts git work, so that button waits for git. */
/** tool.clt's detail when git runs but is older than rt needs, else null. */
function cltOutdated(rows: ReadonlyMap<string, Row>): string | null {
  const clt = rows.get("tool.clt");
  return clt?.status === "invalid" ? (clt.detail ?? null) : null;
}

export function cltRow(i: { cltInstalled: boolean; cltOutdated?: string | null; prepare: MacosPrepare }): FormRow | null {
  if (i.cltInstalled) return null;
  const c = FORM_COPY.clt;
  const base = { id: "tool.clt", title: c.title, subtext: c.subtext, waiting: c.installing, watch: true, optional: false };
  if (i.prepare?.running && i.prepare.items.includes(CLT_TOOL)) return { ...base, state: "busy", detail: c.installing, action: null };
  const failure = i.prepare?.failed.find((f) => f.tool === CLT_TOOL);
  return {
    ...base,
    state: "todo",
    detail: failure?.detail ?? i.cltOutdated ?? c.notInstalled,
    action: { type: "install", label: i.cltOutdated ? c.update : c.install, tool: CLT_TOOL, via: "apple-clt" },
  };
}

export interface InviteInputs {
  rows: ReadonlyMap<string, Row>;
  forge: { provider: Forge; host: string } | null;
  /** The forge username the invite was made for. */
  forgeLogin: string | null;
  ghSignedIn: boolean;
  cltInstalled: boolean;
  /** tool.clt's detail when git is installed but older than rt needs. */
  cltOutdated?: string | null;
  prepare: MacosPrepare;
  /** The forge host this Mac's user confirmed through `connect --host`. */
  confirmedHost: string | null;
}

interface ForgeAccountInputs {
  id: string;
  forge: { provider: Forge; host: string };
  account: Row | undefined;
  role: ForgeRole;
  subtext: string;
  connected: string;
  /** Only where the host is the member's own input (a create read's `--host`). */
  confirmsHost?: boolean;
  confirmedHost?: string | null;
}

/**
 * An invite's or a team's declared host is shown, never confirmed for the
 * member: connect refuses it, and Create token never sends them there, until
 * they pass `--host` themselves (the same gate as the org rows' Connect).
 * Until then the row offers that terminal command, not a token field: a plain
 * connect checks the token against gitlab.com, so a self-hosted one could only fail.
 */
function forgeAccountRow(o: ForgeAccountInputs): FormRow {
  const c = FORM_COPY.invite;
  const base = { id: o.id, title: TITLES[o.forge.provider], subtext: o.subtext, waiting: null, watch: false, optional: false };
  if (o.account?.status === "ready") return { ...base, state: "done", detail: o.connected, action: null };
  const trusted = o.confirmsHost === true || mayOfferTokenToHost(o.forge.host, o.confirmedHost);
  if (!trusted) {
    const steps = isValidHostname(o.forge.host) ? connectHostSteps(o.forge.provider, o.forge.host) : null;
    return { ...base, state: "todo", detail: c.confirmHost(o.forge), action: steps };
  }
  return {
    ...base,
    state: "todo",
    detail: o.account?.detail ?? "",
    action: {
      type: "connect",
      label: c.connect,
      integration: o.forge.provider,
      fields: [tokenField(o.forge.provider, o.role)],
      create: { label: c.createToken, url: tokenCreateLink(o.forge.provider, o.role, o.forge.host).url },
      ...(o.confirmsHost ? userHostConnect(o.forge) : {}),
    },
  };
}

/**
 * A plain `rt setup gitlab connect` checks the token against the host this Mac
 * already confirmed, else gitlab.com, so a self-hosted create passes `--host`,
 * which connect records once the token works. The host goes through as typed:
 * `rt team create` compares it to the recorded one exactly. localhost and IP
 * literals are never a forge's address.
 */
function userHostConnect(forge: { provider: Forge; host: string }): { verb?: string[] } {
  const { provider, host } = forge;
  if (provider !== "gitlab" || host === "gitlab.com" || !isValidHostname(host)) return {};
  if (!host.includes(".") || /^[0-9.]+$/.test(host)) return {};
  return { verb: ["setup", "gitlab", "connect", "--host", host] };
}

export function inviteRows(i: InviteInputs): FormRow[] {
  const rows: FormRow[] = [];
  const clt = cltRow(i);
  if (clt) rows.push(clt);
  if (i.forge && (i.forge.provider === "gitlab" || !i.ghSignedIn)) {
    const c = FORM_COPY.invite;
    rows.push(
      forgeAccountRow({
        id: "forge.token",
        forge: i.forge,
        account: i.rows.get(`account.${i.forge.provider}`),
        role: "member",
        subtext: c.tokenSubtext(i.forge.provider),
        connected: i.forgeLogin ? c.connectedAs(i.forgeLogin) : c.connected,
        confirmedHost: i.confirmedHost,
      }),
    );
  }
  return rows;
}

export interface CreateInputs {
  rows: ReadonlyMap<string, Row>;
  forge: { provider: Forge; host: string };
  ghSignedIn: boolean;
  cltInstalled: boolean;
  /** tool.clt's detail when git is installed but older than rt needs. */
  cltOutdated?: string | null;
  prepare: MacosPrepare;
}

/** Create team clones the new repo with git, and makes it with the token unless gh is signed in on GitHub. */
export function createRows(i: CreateInputs): FormRow[] {
  const rows: FormRow[] = [];
  const clt = cltRow(i);
  if (clt) rows.push(clt);
  if (i.forge.provider === "gitlab" || !i.ghSignedIn) {
    const c = FORM_COPY.invite;
    rows.push(
      forgeAccountRow({
        id: "forge.token",
        forge: i.forge,
        account: i.rows.get(`account.${i.forge.provider}`),
        role: "owner",
        subtext: c.tokenSubtext(i.forge.provider),
        connected: c.connected,
        confirmsHost: true,
      }),
    );
  }
  return rows;
}

/** The rows a full run sets up itself, so no form screen asks for them first. */
export const RUN_FIXES: ReadonlySet<string> = new Set([
  "perm.login-items",
  "tool.daemon",
  "tool.plugins",
  "tool.rt-link",
  "tool.shell",
  "tool.intercepts",
  "tool.proxy",
  "tool.extension",
  "tool.vsix",
  "tool.fast-browser",
  "tool.linear-mcp",
  "team.sync",
  "team.marketplace",
  "team.identity",
  "tool.state-backup",
  "home.backup",
  "skills.writing-style",
]);

/** herdr reading needs-you is a newer build or its Claude integration away, which the run's herdr.integration step installs; a server waiting on Restart is the person's. */
export function runFixes(r: Row): boolean {
  return RUN_FIXES.has(r.id) || r.id.startsWith("pack.") || r.waitsForInstall === true || (r.id === "tool.herdr" && r.status === "needs-you" && !endsPanes(r));
}

function planRows(plan: Plan): Row[] {
  return plan.groups.flatMap((g) => g.rows);
}

function blockingIds(plan: Plan): Set<string> {
  return new Set([...plan.requiredMissing, ...plan.finishBlockedBy]);
}

type FormForge = { provider: Forge; host: string };

/** What a path's screens draw as their own rows; ownership reads it so a row they do not draw falls through to the extra rows. */
export interface DrawnContext {
  path: FormPath;
  /** The team's forge; Just me draws its own GitHub and GitLab rows instead. */
  forge: FormForge | null;
  signIn: readonly ToolRequirement[];
}

function drawnForge(d: Pick<DrawnContext, "path" | "forge">): FormForge | null {
  return d.path === "solo" ? null : d.forge;
}

/**
 * Every plan row a section draws as its own row on this path. `home.backup`
 * stays out: its plan row is what says whether a push landed.
 */
export function formOwnedIds(plan: Plan, d: DrawnContext): Set<string> {
  const owned = new Set(["perm.fda", "perm.notifications", "tool.clt", "tool.claude", "tool.chrome", "tool.fast-browser-extension"]);
  const forge = drawnForge(d);
  if (forge) owned.add(`account.${forge.provider}`);
  if (d.path === "create") owned.add("account.slack-app");
  if (d.path === "solo") {
    owned.add("account.github");
    owned.add("account.gitlab");
    return owned;
  }
  owned.add("account.slack");
  owned.add("account.linear");
  for (const tool of d.signIn) {
    owned.add(`tool.team.${tool.name}`);
    const session = sessionIntegration(tool);
    if (session) owned.add(`account.${session}`);
  }
  for (const r of planRows(plan)) if (r.id.startsWith(REPO_PLACE_ROW_PREFIX)) owned.add(r.id);
  return owned;
}

type AccountsPrepare = (PrepareRecord & { running: boolean }) | null;

function preparedTool(rowId: string): string | null {
  if (rowId === "tool.herdr") return "herdr";
  if (rowId === "tool.flock") return FLOCK_TOOL;
  return rowId.startsWith("tool.team.") ? rowId.slice("tool.team.".length) : null;
}

function installing(prepare: AccountsPrepare, tool: string | null): boolean {
  return tool !== null && prepare?.running === true && prepare.items.includes(tool);
}

function installFailure(prepare: AccountsPrepare, tool: string | null): string | null {
  return (tool !== null && prepare?.failed.find((f) => f.tool === tool)?.detail) || null;
}

function extraRow(r: Row, prepare: AccountsPrepare): FormRow {
  const tool = preparedTool(r.id);
  const base = { id: r.id, title: r.title, subtext: r.why, waiting: null, watch: true };
  if (installing(prepare, tool)) return { ...base, state: "busy", detail: FORM_COPY.installing, action: null, optional: false };
  return { ...base, state: "todo", detail: installFailure(prepare, tool) ?? r.detail, action: r.action, optional: r.action === null };
}

/**
 * The rows holding Install or Finish that no section draws. Before a run only
 * those a run cannot set up; after one, only those it should have and did not.
 */
export function extraRows(plan: Plan, owned: Set<string>, opts: { afterRun: boolean; prepare: AccountsPrepare }): FormRow[] {
  const blocking = blockingIds(plan);
  return planRows(plan)
    .filter((r) => blocking.has(r.id) && !owned.has(r.id) && runFixes(r) === opts.afterRun)
    .map((r) => extraRow(r, opts.prepare));
}

export interface ConnectInputs extends DrawnContext {
  plan: Plan;
  forgeLogin: string | null;
  signIn: ToolRequirement[];
  /** The accounts stage. */
  prepare: AccountsPrepare;
  logins: Partial<Record<LoginTool, LoginSession>>;
  /** The forge host this Mac's user confirmed through `connect --host`. */
  confirmedHost: string | null;
}

type ConnectRow = Omit<FormRow, "optional"> & { optional?: boolean };

/** A row nobody can press anything on never holds Continue; a busy row will turn into one they can. */
function settle(r: ConnectRow): FormRow {
  return { ...r, optional: r.optional ?? (r.state === "todo" && r.action === null) };
}

const GH_LOGIN = /^Signed in through the gh CLI as (\S+)/;

function forgeRow(i: ConnectInputs, rows: ReadonlyMap<string, Row>): ConnectRow | null {
  const c = FORM_COPY.connect;
  const forge = drawnForge(i);
  if (forge === null) return null;
  const account = rows.get(`account.${forge.provider}`);
  const login = (account?.status === "ready" ? GH_LOGIN.exec(account.detail)?.[1] : undefined) ?? i.forgeLogin;
  const connected = login === null ? c.connected : i.path === "join" ? c.connectedFromInvite(login) : FORM_COPY.invite.connectedAs(login);
  const role: ForgeRole = i.path === "create" ? "owner" : "member";
  return forgeAccountRow({ id: "forge", forge, account, role, subtext: FORM_COPY.invite.tokenSubtext(forge.provider), connected, confirmedHost: i.confirmedHost });
}

/** Just me connects either forge, neither required: GitLab keeps its own host. */
function soloForgeRows(i: ConnectInputs, rows: ReadonlyMap<string, Row>): ConnectRow[] {
  const c = FORM_COPY.connect;
  const github = rows.get("account.github");
  const gitlab = rows.get("account.gitlab");
  const ghLogin = (github?.status === "ready" ? GH_LOGIN.exec(github.detail)?.[1] : undefined) ?? i.forgeLogin;
  const asLogin = (login: string | null) => (login === null ? c.connected : FORM_COPY.invite.connectedAs(login));
  const githubRow = forgeAccountRow({ id: "forge", forge: { provider: "github", host: "github.com" }, account: github, role: "member", subtext: c.soloForge, connected: asLogin(ghLogin), confirmedHost: i.confirmedHost });
  const gitlabHost = confirmedGitlabHost({ forgeHost: i.confirmedHost ?? undefined });
  const gitlabRow = forgeAccountRow({ id: "forge.gitlab", forge: { provider: "gitlab", host: gitlabHost ?? "gitlab.com" }, account: gitlab, role: "member", subtext: c.soloGitlab, connected: c.connected, confirmedHost: gitlabHost });
  return [
    { ...githubRow, optional: true },
    { ...gitlabRow, optional: true, ...(gitlab?.status === "missing" ? { detail: c.soloGitlabHint } : {}) },
  ];
}

function slackAppRow(i: ConnectInputs, rows: ReadonlyMap<string, Row>): ConnectRow | null {
  const app = rows.get("account.slack-app");
  if (i.path !== "create" || !app) return null;
  const c = FORM_COPY.connect.slackApp;
  const done = app.status === "ready";
  return { id: "slack-app", title: c.title, subtext: c.subtext, state: done ? "done" : "todo", detail: done ? FORM_COPY.connect.connected : app.detail, action: done ? null : app.action, waiting: null, watch: false };
}

const SLACK_CONNECT: Action = { type: "oauth", label: FORM_COPY.connect.slack.label, integration: "slack", verb: ["setup", "slack", "connect"] };

/** Before the team's Slack app exists, or while the owner still has to share its secret, Connect Slack cannot work: the row keeps the plan's own wait. */
function slackRow(i: ConnectInputs, rows: ReadonlyMap<string, Row>): ConnectRow | null {
  const slack = rows.get("account.slack");
  if (!slack) return null;
  const c = FORM_COPY.connect.slack;
  const base = { id: "slack", title: c.title, subtext: c.subtext(i.forge?.provider ?? "github"), waiting: c.waiting, watch: true };
  if (slack.status === "ready") return { ...base, state: "done", detail: FORM_COPY.connect.connected, action: null };
  if (slack.action?.type === "oauth") return { ...base, state: "todo", detail: slack.detail, action: SLACK_CONNECT };
  return { ...base, state: "todo", detail: slack.detail, action: slack.action, waiting: null, optional: slack.action === null || !slack.required };
}

const CLAUDE_INSTALL: Action = { type: "install", label: "Install", tool: "claude", via: "vendor" };

function claudeRow(i: ConnectInputs, rows: ReadonlyMap<string, Row>): ConnectRow {
  const c = FORM_COPY.connect.claude;
  const claude = rows.get("tool.claude");
  const base = { id: "claude", title: c.title, subtext: c.subtext, waiting: null, watch: true };
  if (claude?.status === "ready") return { ...base, state: "done", detail: claude.detail, action: null };
  if (claude?.action?.type === "install") {
    if (installing(i.prepare, "claude")) return { ...base, state: "busy", detail: FORM_COPY.installing, action: null };
    return { ...base, state: "todo", detail: installFailure(i.prepare, "claude") ?? claude.detail, action: CLAUDE_INSTALL, waiting: FORM_COPY.installing };
  }
  if (i.logins.claude) {
    return {
      ...base,
      state: "waiting",
      detail: FINISH_IN_BROWSER,
      action: { type: "form", label: c.pasteCode, verb: ["setup", "claude", "code"], fields: [{ name: "code", label: c.codeField, secret: true }] },
    };
  }
  return { ...base, state: "todo", detail: claude?.detail ?? "", action: CLAUDE_SIGNIN_ACTION };
}

function sessionIntegration(tool: ToolRequirement): LoginTool | null {
  const connect = tool.connect;
  if (!connect || !("integration" in connect) || !CLI_SESSION_INTEGRATIONS.includes(connect.integration)) return null;
  return connect.integration as LoginTool;
}

/**
 * A tool with its own sign-in verb has no check rt can read, so once it is
 * installed its row offers the verb without holding Continue.
 */
function signInRow(i: Pick<ConnectInputs, "prepare" | "logins">, rows: ReadonlyMap<string, Row>, tool: ToolRequirement): ConnectRow {
  const c = FORM_COPY.connect.teamTool;
  const session = sessionIntegration(tool);
  const base = { id: `signin.${tool.name}`, title: session ? integrationDef(session).title : tool.name, subtext: tool.why.trim() || c.subtext, waiting: null, watch: true };
  const installed = rows.get(`tool.team.${tool.name}`);
  if (installed && installed.status !== "ready") {
    if (installed.status === "missing" && installing(i.prepare, tool.name)) return { ...base, state: "busy", detail: FORM_COPY.installing, action: null };
    return { ...base, state: "todo", detail: installFailure(i.prepare, tool.name) ?? installed.detail, action: installed.action };
  }
  if (session === null) {
    const connect = tool.connect as { verb: string[]; label: string };
    return { ...base, state: "todo", detail: installed?.detail ?? "", action: { type: "run", label: connect.label, verb: connect.verb }, optional: true };
  }
  const account = rows.get(`account.${session}`);
  if (account?.status === "ready") return { ...base, state: "done", detail: account.detail, action: null };
  const live = i.logins[session];
  if (live) {
    const detail = live.code ? c.code(live.code) : FINISH_IN_BROWSER;
    const action: Action = live.url ? { type: "open-url", label: c.openAgain, url: live.url } : { type: "run", label: c.label, verb: ["setup", session, "connect"] };
    return { ...base, state: "waiting", detail, action };
  }
  return { ...base, state: "todo", detail: account?.detail ?? "", action: { type: "run", label: c.label, verb: ["setup", session, "connect"] } };
}

const LINEAR_CREATE = { label: FORM_COPY.connect.linear.label, url: "https://linear.app/settings/account/security" };

function linearRow(rows: ReadonlyMap<string, Row>): ConnectRow | null {
  const linear = rows.get("account.linear");
  if (!linear) return null;
  const c = FORM_COPY.connect.linear;
  const base = { id: "linear", title: c.title, subtext: c.subtext, waiting: null, watch: false };
  if (linear.status === "ready") return { ...base, state: "done", detail: FORM_COPY.connect.connected, action: null };
  return {
    ...base,
    state: "todo",
    detail: linear.detail,
    action: { type: "connect", label: FORM_COPY.invite.connect, integration: "linear", fields: integrationDef("linear").fields, create: LINEAR_CREATE },
  };
}

const GET_CHROME: Action = { type: "open-url", label: FORM_COPY.connect.fastBrowser.getChrome, url: "https://www.google.com/chrome/" };

function isStoreInstall(action: Action | null): boolean {
  return action?.type === "open-url" && FAST_BROWSER_ADD_ACTION.type === "open-url" && action.url === FAST_BROWSER_ADD_ACTION.url;
}

/**
 * The accounts record runs for every install in it, so Installing only
 * stands in when Fast Browser's report offers nothing to press. A row still
 * without an action once that ends can never see the extension land, so it
 * stays optional with the setup's reason.
 */
function fastBrowserRow(rows: ReadonlyMap<string, Row>, prepare: AccountsPrepare): ConnectRow {
  const c = FORM_COPY.connect.fastBrowser;
  const base = { id: "fast-browser", title: c.title, subtext: c.subtext, waiting: null, watch: true };
  const chrome = rows.get("tool.chrome");
  if (chrome && chrome.status !== "ready") return { ...base, state: "todo", detail: chrome.detail, action: GET_CHROME };
  const extension = rows.get("tool.fast-browser-extension");
  if (extension?.status === "ready") return { ...base, state: "done", detail: c.done, action: null };
  if (isStoreInstall(extension?.action ?? null)) return { ...base, state: "todo", detail: extension!.detail, action: FAST_BROWSER_ADD_ACTION, waiting: c.waiting };
  const action = extension?.action ?? null;
  if (action === null && installing(prepare, FAST_BROWSER)) return { ...base, state: "busy", detail: FORM_COPY.installing, action: null };
  return { ...base, state: "todo", detail: (action === null ? installFailure(prepare, FAST_BROWSER) : null) ?? extension?.detail ?? "", action };
}

/** Fast Browser is optional on solo, so its row never holds a solo Continue. */
export function connectRows(i: ConnectInputs): FormRow[] {
  const rows = new Map(planRows(i.plan).map((r) => [r.id, r]));
  const team = i.path !== "solo";
  const list: (ConnectRow | null)[] = [
    ...(team ? [forgeRow(i, rows)] : soloForgeRows(i, rows)),
    team ? slackAppRow(i, rows) : null,
    team ? slackRow(i, rows) : null,
    claudeRow(i, rows),
    ...(team ? i.signIn.map((tool) => signInRow(i, rows, tool)) : []),
    ...extraRows(i.plan, formOwnedIds(i.plan, i), { afterRun: false, prepare: i.prepare }),
    team ? linearRow(rows) : null,
    team ? fastBrowserRow(rows, i.prepare) : { ...fastBrowserRow(rows, i.prepare), subtext: FORM_COPY.connect.soloFastBrowser, optional: true },
  ];
  return list.filter((r): r is ConnectRow => r !== null).map(settle);
}

const TEAM_TOOL_PREFIX = "tool.team.";

function teamToolName(id: string, signIn: readonly ToolRequirement[]): string | null {
  if (id.startsWith(TEAM_TOOL_PREFIX)) return id.slice(TEAM_TOOL_PREFIX.length);
  return signIn.find((tool) => sessionIntegration(tool) !== null && id === `account.${sessionIntegration(tool)}`)?.name ?? null;
}

/** True with nothing blocking too, so a told name can hold the tools stage on its own. */
export function onlyTeamToolsBlock(plan: Plan, signIn: readonly ToolRequirement[]): boolean {
  return [...blockingIds(plan)].every((id) => teamToolName(id, signIn) !== null);
}

/** A tool the team removed or made optional drops out, or it would hold a screen with nothing to finish. */
export function unackedTools(notices: ToolNotices, tools: readonly ToolRequirement[]): string[] {
  const required = new Set(tools.filter((tool) => !tool.optional).map((tool) => tool.name));
  return notices.told.filter((name) => required.has(name) && !notices.acked.includes(name));
}

export interface ToolsInputs extends Pick<ConnectInputs, "prepare" | "logins"> {
  plan: Plan;
  tools: readonly ToolRequirement[];
  signIn: readonly ToolRequirement[];
  /** Told and not yet acknowledged, so a resolved tool stays on screen as done until Done. */
  unacked: readonly string[];
}

/** The button already says a tool is missing or signed out; any other reason a row is open is news. */
function repeatsItsButton(rows: ReadonlyMap<string, Row>, r: Row, tool: ToolRequirement | undefined): boolean {
  if (r.status === "missing") return true;
  if (r.status !== "ready") return false;
  const session = tool ? sessionIntegration(tool) : null;
  return session === null || rows.get(`account.${session}`)?.status !== "error";
}

function pressFailure(prepare: AccountsPrepare, tool: string): string | null {
  return prepare?.pressFailed?.find((f) => f.tool === tool)?.detail || null;
}

function failedInstallRow(drawn: FormRow, install: Action, tool: ToolRequirement | undefined): FormRow {
  const steps = tool ? teamToolManualSteps(tool) : null;
  return { ...drawn, tone: "failed", action: { ...install, label: FORM_COPY.tools.retry }, ...(steps ? { secondary: steps } : {}) };
}

function toolRow(i: ToolsInputs, rows: ReadonlyMap<string, Row>, r: Row): FormRow {
  const name = r.id.slice(TEAM_TOOL_PREFIX.length);
  const signIn = i.signIn.find((t) => t.name === name);
  const plain = signIn ? settle({ ...signInRow(i, rows, signIn), id: r.id }) : extraRow(r, i.prepare);
  if (!signIn && r.status === "ready") return { ...plain, state: "done", detail: r.detail, action: null, optional: false };
  if (plain.state !== "todo") return plain;
  const drawn = plain.action?.type === "install" ? { ...plain, waiting: FORM_COPY.installing } : plain;
  // The record outlives the failure, so a tool installed by hand since then has nothing to report.
  const failure = r.status === "ready" ? null : (pressFailure(i.prepare, name) ?? installFailure(i.prepare, name));
  if (failure === null) return repeatsItsButton(rows, r, signIn) ? { ...drawn, detail: "" } : drawn;
  const told = { ...drawn, detail: failure };
  return told.action?.type === "install" ? failedInstallRow(told, told.action, i.tools.find((t) => t.name === name)) : told;
}

export function toolsRows(i: ToolsInputs): FormRow[] {
  const names = new Set(i.unacked);
  for (const id of blockingIds(i.plan)) {
    const name = teamToolName(id, i.signIn);
    if (name !== null) names.add(name);
  }
  const all = planRows(i.plan);
  const rows = new Map(all.map((r) => [r.id, r]));
  return all.filter((r) => r.id.startsWith(TEAM_TOOL_PREFIX) && names.has(r.id.slice(TEAM_TOOL_PREFIX.length))).map((r) => toolRow(i, rows, r));
}

export function toolsForm(rows: FormRow[]): NonNullable<SetupForm["tools"]> {
  const c = FORM_COPY.tools;
  const allDone = allAnswered(rows);
  if (allDone) return { heading: c.allSet, allDone };
  return { heading: rows.length === 1 ? c.one : c.many(rows.length), allDone };
}

/** `forge` and `signIn` are the connect screen's, so a run's leftovers never draw one of its rows twice. */
export interface ThisMacInputs extends DrawnContext {
  plan: Plan;
  signIn: ToolRequirement[];
  /** The last run ended ok and no choice has been made since it. */
  ranOk: boolean;
  cltInstalled: boolean;
  /** tool.clt's detail when git is installed but older than rt needs. */
  cltOutdated?: string | null;
  prepare: MacosPrepare;
  backup: HomeBackupChoice | undefined;
  /** The home repo's origin, or the staged url before the repo exists. */
  homeRemote: string | null;
  /** The home repo has an origin `rt home restore` cannot open (a local path, an http or git:// url). */
  originUnsupported?: boolean;
  ghSignedIn: boolean;
  /** The device sign-in record: live, or ended with an outcome. */
  githubSignIn: GitHubSignIn | null;
  /** rt's stored GitHub token can already create the repo. */
  githubReady: boolean;
  /** rt holds a GitHub token, whatever it can do: a sign-in would overwrite it. */
  githubStored: boolean;
  githubClientId: string;
  /** `adopts`: a coming run records the candidate (Just me intent on disk), so the row may show it as chosen. */
  repoRoot: { configured: string | null; staged: string | null; candidate: string | null; adopts?: boolean };
}

/** An answer only the run is left to land is done here: Set up this Mac starts that run. */
function placeRow(r: Row): FormRow {
  const place = r.action?.type === "place-repo" ? r.action : null;
  // A default clone path nobody picked is a question still open, though `rt setup apply` would take the default.
  const done = (r.status === "ready" && place?.answered !== false) || place?.awaitsRun === true;
  return { id: r.id, title: r.title, subtext: place?.board ?? r.why, state: done ? "done" : "todo", detail: r.detail, action: r.action, waiting: null, watch: false, optional: false };
}

/** `adopts` mirrors adoptSuggestedRepoRoot: a Just me run records the found folder only when it passes the same check as a picked one. */
function repoRootInputs(p: Probes, intent: SetupIntent | null): ThisMacInputs["repoRoot"] {
  const candidate = detectCandidate(p);
  const adopts = intent?.mode === "solo" && candidate !== null && checkRepoRoot(p, candidate).ok;
  return { configured: configuredRepoRoots(p)[0] ?? null, staged: readStagedRepoRoot(p), candidate, adopts };
}

function repoRootRow(i: ThisMacInputs): FormRow {
  const c = FORM_COPY.thisMac.repos;
  // The suggestion is the answer until the member picks another; settings.seed records it (adoptSuggestedRepoRoot).
  const chosen = i.repoRoot.staged ?? i.repoRoot.configured ?? (i.repoRoot.adopts ? i.repoRoot.candidate : null);
  return {
    id: "repos.root",
    title: c.title,
    subtext: c.root,
    state: chosen ? "done" : "todo",
    detail: chosen ?? "",
    action: { type: "choose-folder", label: chosen ? c.change : c.choose, startAt: chosen ?? i.repoRoot.candidate },
    waiting: null,
    watch: false,
    optional: false,
  };
}

function backupRow(i: ThisMacInputs): FormRow {
  const c = FORM_COPY.thisMac.settings;
  // Unanswered until the member picks: a silent default of local is how every Mac so far skipped the backup.
  const selected = i.backup?.mode;
  return {
    id: "settings.backup",
    title: i.path === "solo" ? c.soloTitle : c.title,
    subtext: c.subtext,
    state: selected ? "done" : "todo",
    detail: selected ? c[selected] : "",
    action: {
      type: "choose",
      label: c.change,
      verb: ["setup", "home-backup"],
      options: [
        { id: "remote", label: c.remote, detail: c.remoteDetail },
        { id: "local", label: c.local, detail: c.localDetail, warn: true },
      ],
      ...(selected ? { selected } : {}),
    },
    waiting: null,
    watch: false,
    optional: false,
  };
}

/** Choosing remote alone stages nothing, so the row stays open until a url or a create is staged. */
function remoteRow(i: ThisMacInputs): FormRow | null {
  if (i.backup?.mode !== "remote") return null;
  const c = FORM_COPY.thisMac.remote;
  const base = { id: "settings.remote", title: c.title, subtext: c.subtext, waiting: null, watch: false, optional: false };
  if (i.homeRemote !== null) return { ...base, state: "done", detail: i.homeRemote, action: null };
  // An origin restore cannot open is replaced by a url; a staged create, a create or a sign-in would only meet that origin again.
  if (i.originUnsupported) return urlRow(base, c);
  if (i.backup.create) return { ...base, state: "done", detail: c.creates, action: null };
  const signInVerb = ["setup", "github", "sign-in"];
  const sign = i.githubSignIn;
  if (sign && sign.outcome === undefined) {
    const t = FORM_COPY.connect.teamTool;
    return { ...base, state: "waiting", detail: t.code(sign.userCode), action: { type: "open-url", label: t.openAgain, url: sign.url }, watch: true };
  }
  // Running the backup verb again stages the create, so a token or gh that can create the repo needs no sign-in.
  if (i.githubReady || i.ghSignedIn) {
    return { ...base, state: "todo", detail: "", action: { type: "run", label: c.create, verb: ["setup", "home-backup", "remote"] } };
  }
  if (i.githubClientId && !i.githubStored) {
    const detail = sign ? (sign.outcome === "declined" ? c.declined : c.expired) : "";
    return { ...base, state: "todo", detail, ...(sign ? {} : { subtext: c.signInSubtext }), action: { type: "run", label: c.signIn, verb: signInVerb } };
  }
  return urlRow(base, c);
}

function urlRow(base: Pick<FormRow, "id" | "title" | "subtext" | "waiting" | "watch" | "optional">, c: (typeof FORM_COPY)["thisMac"]["remote"]): FormRow {
  return {
    ...base,
    state: "todo",
    detail: "",
    action: {
      type: "form",
      label: c.use,
      verb: ["home", "remote", "set"],
      fields: [{ name: "url", label: c.field, secret: false, hint: c.hint }],
    },
  };
}

/** Git leads on every path: Just me's run refuses before its first step without it. */
export function thisMacRows(i: ThisMacInputs): FormRow[] {
  const repos = i.path === "solo" ? [repoRootRow(i)] : planRows(i.plan).filter((r) => r.id.startsWith(REPO_PLACE_ROW_PREFIX)).map(placeRow);
  const list: (FormRow | null)[] = [
    cltRow(i),
    ...repos,
    backupRow(i),
    remoteRow(i),
    ...(i.ranOk ? extraRows(i.plan, formOwnedIds(i.plan, i), { afterRun: true, prepare: i.prepare }) : []),
  ];
  return list.filter((r): r is FormRow => r !== null);
}

export interface RestoreInputs {
  cltInstalled: boolean;
  cltOutdated?: string | null;
  prepare: MacosPrepare;
  githubClientId: string;
  githubStored: boolean;
  githubSignIn: GitHubSignIn | null;
}

/** Optional, since a public backup or one on GitLab needs no GitHub token. */
function restoreGitHubRow(i: RestoreInputs): FormRow | null {
  if (!i.githubClientId) return null;
  const c = FORM_COPY.restore.github;
  const base = { id: "restore.github", title: c.title, subtext: c.subtext, waiting: null, watch: false, optional: true };
  // A backup the held token can't see may belong to another account, so signing in again stays on offer.
  if (i.githubStored) return { ...base, state: "done", detail: c.signedIn, action: { type: "run", label: c.signInAgain, verb: ["setup", "github", "sign-in"] } };
  const sign = i.githubSignIn;
  if (sign && sign.outcome === undefined) {
    const t = FORM_COPY.connect.teamTool;
    return { ...base, state: "waiting", detail: t.code(sign.userCode), action: { type: "open-url", label: t.openAgain, url: sign.url }, watch: true };
  }
  const r = FORM_COPY.thisMac.remote;
  const detail = sign ? (sign.outcome === "declined" ? r.declined : r.expired) : "";
  return { ...base, state: "todo", detail, action: { type: "run", label: r.signIn, verb: ["setup", "github", "sign-in"] } };
}

export function restoreRows(i: RestoreInputs): FormRow[] {
  return [cltRow(i), restoreGitHubRow(i)].filter((r): r is FormRow => r !== null);
}

const EMPTY_SNAPSHOT: TeamSnapshot = { slug: "", integrations: {}, trackingIdentities: [], marketplaces: [], plugins: [], remote: null };

function isReady(rows: ReadonlyMap<string, Row>, id: string): boolean {
  return rows.get(id)?.status === "ready";
}

function ghSignedIn(rows: ReadonlyMap<string, Row>): boolean {
  const github = rows.get("account.github");
  return github?.status === "ready" && github.detail.startsWith("Signed in through the gh CLI");
}

function macosPrepare(p: Probes): MacosPrepare {
  return readPrepare(p, "macos", undefined, () => p.now());
}

/** Only this Mac's rows and the accounts: the tools group's probes are slow and nothing on this screen waits on them. */
async function inviteSection(p: Probes, secrets: SecretPresence): Promise<FormRow[]> {
  const intent = readIntent(p);
  const snapshot = enrichSnapshotForge(EMPTY_SNAPSHOT, intent);
  const overrides = readUserIntegrationOverrides({ read: probeUserSettingsReader(p) });
  const [mac, accounts] = await Promise.all([macRows(p), accountRows(p, snapshot, [], secrets, intent, overrides)]);
  const rows = new Map([...mac, ...accounts].map((r) => [r.id, r]));
  return inviteRows({
    rows,
    forge: snapshot.integrations.forge ?? null,
    forgeLogin: intent?.mode === "join" ? (intent.join?.pointer.username ?? null) : null,
    ghSignedIn: ghSignedIn(rows),
    cltInstalled: isReady(rows, "tool.clt"), cltOutdated: cltOutdated(rows),
    prepare: macosPrepare(p),
    confirmedHost: overrides.forgeHost ?? null,
  });
}

export interface CreateChoice {
  forge: Forge;
  /** A self-hosted forge's host; null reads the forge's own. */
  host: string | null;
}

const DEFAULT_HOST: Record<Forge, string> = { github: "github.com", gitlab: "gitlab.com" };

async function createSection(p: Probes, secrets: SecretPresence, choice: CreateChoice): Promise<FormRow[]> {
  const forge = { provider: choice.forge, host: choice.host ?? DEFAULT_HOST[choice.forge] };
  const snapshot: TeamSnapshot = { ...EMPTY_SNAPSHOT, integrations: { forge } };
  const [mac, accounts] = await Promise.all([macRows(p), accountRows(p, snapshot, [], secrets, null, readUserIntegrationOverrides({ read: probeUserSettingsReader(p) }))]);
  const rows = new Map([...mac, ...accounts].map((r) => [r.id, r]));
  return createRows({ rows, forge, ghSignedIn: ghSignedIn(rows), cltInstalled: isReady(rows, "tool.clt"), cltOutdated: cltOutdated(rows), prepare: macosPrepare(p) });
}

async function restoreSection(p: Probes, token: () => Promise<string | null>, clientId: string): Promise<FormRow[]> {
  const rows = new Map((await macRows(p)).map((r) => [r.id, r]));
  return restoreRows({
    cltInstalled: isReady(rows, "tool.clt"), cltOutdated: cltOutdated(rows),
    prepare: macosPrepare(p),
    githubClientId: clientId,
    githubStored: (await token()) !== null,
    githubSignIn: readGitHubSignIn(p),
  });
}

interface Clone {
  slug: string;
  record: TeamLocalRecord;
}

/** The redeem clears the join intent, so the joined team's own record keeps the names the wait and this-Mac screens show. */
function formTeam(intent: SetupIntent | null, joined: Clone | undefined): SetupForm["team"] {
  const pointer = intent?.mode === "join" ? intent.join?.pointer : undefined;
  if (pointer) return { slug: pointer.team, name: pointer.name, invitedBy: pointer.owner };
  if (!joined) return null;
  return { slug: joined.slug, name: joined.record.teamName ?? joined.slug, invitedBy: joined.record.invitedBy ?? null };
}

/** With several joined teams, one still waiting on its admin comes first: a Join from Settings lands on the wait. */
function joinedClone(p: Probes, clones: Clone[]): { clone: Clone; approval: ApprovalState } | undefined {
  const joined = clones.filter((c) => c.record.joinedByRt).map((clone) => ({ clone, approval: approvalState(p, clone.slug) }));
  return joined.find((j) => j.approval.kind === "waiting") ?? joined[0];
}

/** Just me draws rows a member may skip, so its note never asks for every row. */
export function continueNote(path: FormPath | null): string {
  const c = FORM_COPY.connect;
  return (path ?? "solo") === "solo" ? c.soloFooter : c.footer;
}

/** Every row answered, or optional. */
export function allAnswered(rows: FormRow[] | undefined): boolean {
  return rows !== undefined && rows.every((r) => r.optional || r.state === "done");
}

/** After an ok run whose only open rows are leftovers, a run is not what is next: each leftover's own action is, and the form records Finish once they are done. */
export function startButton(path: FormPath | null, ranOk: boolean, rows: FormRow[], leftoverIds: ReadonlySet<string>): { label: string; note: string } {
  const c = FORM_COPY.thisMac;
  const open = rows.filter((r) => !r.optional && r.state !== "done");
  if (ranOk && open.length > 0 && open.every((r) => leftoverIds.has(r.id))) return { label: c.finish, note: c.finishNote };
  return { label: c.start, note: path === "solo" ? c.soloFooter : c.footer };
}

/**
 * The choice from the four cards while it is pending. A run that ends ok
 * clears it, so the team on disk answers after that, and a Mac with no team
 * that has run or finished is Just me.
 */
export function formPath(i: { intent: SetupIntent | null; joined: boolean; created: boolean; orgs: string[]; ranOrFinished: boolean }): FormPath | null {
  const mode = i.intent?.mode;
  if (mode === "join" || mode === "create" || mode === "solo" || mode === "restore") return mode;
  if (i.joined) return "join";
  if (i.created) return "create";
  if (i.orgs.length > 0) return "join";
  return i.ranOrFinished ? "solo" : null;
}

function orgNotice(plan: Plan): Pick<SetupForm, "orgNotice"> {
  const broken = planRows(plan).find((r) => r.id === "org.requirements");
  return broken ? { orgNotice: { title: FORM_COPY.orgNotice, detail: broken.detail } } : {};
}

export interface StageInputs {
  finished: boolean;
  path: FormPath | null;
  macosDone: boolean;
  join: "unredeemed" | ApprovalState["kind"] | null;
  run: SetupRun | undefined;
  connectDone: boolean;
  thisMacDone: boolean;
  needsRun: boolean;
  /** Nothing blocks outside the team's tools and their accounts. */
  onlyTeamTools: boolean;
  /** A tools row can still be answered. One nothing can clear (a tool rt could not read) stays out, or Done could never close the stage. */
  toolsOpen: boolean;
  toolsUnacked: boolean;
}

/**
 * The screen setup is on. An approval rt cannot read lets the member on. A run
 * that ended ok with rows left standing lands on this-mac, where its leftovers
 * are, never back on the bar: `--resume` against an ended run runs it all again.
 * A run still going outranks macOS: a permission that reads unanswered for a
 * moment (the app slow to reply) must not pull the window off the bar it is watching.
 */
export function formStage(i: StageInputs): FormStage {
  if (i.finished) return finishedStage(i);
  const bar = runStage(i.run);
  if (bar === "running") return bar;
  if (!i.macosDone) return "macos";
  if (bar) return bar;
  if (i.path === null) return "path";
  if (i.join === "unredeemed") return "invite";
  if (i.join === "waiting") return "waiting";
  if (i.path === "restore" && i.run === undefined) return "running";
  if (!i.connectDone) return "connect";
  return "this-mac";
}

function runStage(run: SetupRun | undefined): "running" | "paused" | null {
  if (run === undefined) return null;
  if (run.endedAt === undefined) return "running";
  return run.ok === true ? null : "paused";
}

/**
 * A Join from Settings in flight outranks the finished state, and a run
 * outranks the sections: a failed run here started after Finish (nothing
 * finishes a failed run), so its Retry is the way on.
 */
function finishedStage(i: StageInputs): FormStage {
  if (i.join === "unredeemed") return "invite";
  if (i.join === "waiting") return "waiting";
  const bar = runStage(i.run);
  if (bar) return bar;
  if (!i.macosDone) return "macos";
  if (i.onlyTeamTools && (i.toolsOpen || i.toolsUnacked)) return "tools";
  if (!i.connectDone) return "connect";
  if (!i.thisMacDone || i.needsRun) return "this-mac";
  return "ready";
}

/** A row only the bar sets up still blocks Install or Finish. Before an ok run no screen draws it, so Set up this Mac is its fix. */
export function needsRun(plan: Plan): boolean {
  const blocking = blockingIds(plan);
  return planRows(plan).some((r) => blocking.has(r.id) && runFixes(r));
}

const PAUSED_LOG_LINES = 50;

function stepLog(events: string | null, step: string): string[] {
  const lines: string[] = [];
  for (const raw of (events ?? "").split("\n")) {
    if (raw === "") continue;
    try {
      const ev = JSON.parse(raw) as { event?: unknown; id?: unknown; line?: unknown } | null;
      if (ev?.event === "log" && ev.id === step && typeof ev.line === "string") lines.push(ev.line);
    } catch {
      // A line a crash cut off mid-write.
    }
  }
  return lines.slice(-PAUSED_LOG_LINES);
}

export function pausedFor(
  run: SetupRun | undefined,
  extras: { events: string | null; loginItems: Row | undefined; clt?: Row | undefined },
): FormPaused | null {
  const failed = run?.failed;
  if (!failed) return null;
  // rt refuses Retry while the Command Line Tools block it, so their fix has to be on this screen too.
  const clt = extras.clt && extras.clt.status !== "ready" && extras.clt.action ? extras.clt : null;
  // Too old: this screen's button shows no progress or error, and softwareupdate may offer nothing, so it opens the manual steps.
  const cltAction: Action | null = clt
    ? clt.status === "invalid"
      ? { type: "steps", label: FORM_COPY.clt.reinstallSteps, steps: [...CLT_REINSTALL_STEPS] }
      : clt.action
    : null;
  return {
    step: failed.step,
    // A record an older rt wrote can name a step this one no longer has.
    title: STEP_PHASES[failed.step]?.paused ?? failed.detail,
    detail: failed.detail,
    remedy: clt?.detail ?? failed.remedy ?? null,
    log: stepLog(extras.events, failed.step),
    action: cltAction ?? (extras.loginItems?.status === "needs-you" ? extras.loginItems.action : null),
  };
}

const LOGIN_TOOLS: readonly LoginTool[] = ["claude", "doppler", "ldcli"];

function teamForge(p: Probes, plan: Plan, intent: SetupIntent | null): FormForge | null {
  const slug = plan.team.slug;
  return enrichSnapshotForge(slug ? readTeamSnapshot(p, slug) : EMPTY_SNAPSHOT, intent).integrations.forge ?? null;
}

function liveLogins(p: Probes): ConnectInputs["logins"] {
  const logins: ConnectInputs["logins"] = {};
  for (const tool of LOGIN_TOOLS) {
    const live = readLogin(p, tool);
    if (live) logins[tool] = live;
  }
  return logins;
}

async function connectSection(p: Probes, plan: Plan, orgs: string[], path: FormPath): Promise<FormRow[]> {
  const intent = readIntent(p);
  const slug = plan.team.slug;
  const pointerLogin = intent?.mode === "join" ? (intent.join?.pointer.username ?? null) : null;
  return connectRows({
    path,
    plan,
    forge: teamForge(p, plan, intent),
    forgeLogin: (slug && orgs.includes(slug) ? readTeamLocal(p, slug).forgeUsername : undefined) ?? pointerLogin,
    signIn: signInTools(readPackRequirements(p, slug)),
    prepare: readPrepare(p, "accounts", undefined, () => p.now()),
    logins: liveLogins(p),
    confirmedHost: readUserIntegrationOverrides({ read: probeUserSettingsReader(p) }).forgeHost ?? null,
  });
}

function toolsSection(p: Probes, plan: Plan): { rows: FormRow[]; stage: Pick<StageInputs, "onlyTeamTools" | "toolsOpen" | "toolsUnacked"> } {
  const reqs = readPackRequirements(p, plan.team.slug);
  const signIn = signInTools(reqs);
  const tools = dedupeTeamTools(reqs);
  const unacked = unackedTools(readToolNotices(p), tools);
  const rows = toolsRows({ plan, tools, signIn, unacked, prepare: readPrepare(p, "accounts", undefined, () => p.now()), logins: liveLogins(p) });
  return { rows, stage: { onlyTeamTools: onlyTeamToolsBlock(plan, signIn), toolsOpen: !allAnswered(rows), toolsUnacked: unacked.length > 0 } };
}

/** A url staged before Install still counts once the Join page has made the repo without an origin. */
function homeRemote(origin: string | null, backup: HomeBackupChoice | undefined): string | null {
  return origin ?? (backup?.mode === "remote" ? (backup.url ?? null) : null);
}

/** Read only while the remote row is open: the store and the network are not touched on every form read. */
async function githubToken(
  p: Probes,
  backup: HomeBackupChoice | undefined,
  homeRemote: string | null,
  rowIgnoresIt: boolean,
  token: () => Promise<string | null>,
): Promise<{ stored: boolean; ready: boolean }> {
  if (backup?.mode !== "remote" || backup.url !== undefined || backup.create || homeRemote !== null || rowIgnoresIt) return { stored: false, ready: false };
  const stored = await token();
  if (stored === null) return { stored: false, ready: false };
  return { stored: true, ready: (await createCapableGitHubToken(p, async () => stored)) !== null };
}

async function thisMacSection(
  p: Probes,
  plan: Plan,
  path: FormPath,
  state: SetupState,
  token: () => Promise<string | null>,
  clientId: string,
): Promise<FormRow[]> {
  const rows = new Map(planRows(plan).map((r) => [r.id, r]));
  const anyOrigin = await homeOrigin(p);
  const origin = anyOrigin !== null && isRestorableOrigin(anyOrigin) ? anyOrigin : null;
  // A Mac set up before the choice existed already backs up to its origin, so it is not asked again.
  const backup: HomeBackupChoice | undefined = state.homeBackup ?? (origin !== null ? { mode: "remote", url: origin } : undefined);
  const remote = homeRemote(origin, backup);
  const githubSignIn = readGitHubSignIn(p);
  const signedInThroughGh = ghSignedIn(rows);
  const liveSignIn = githubSignIn !== null && githubSignIn.outcome === undefined;
  const github = await githubToken(p, backup, remote, signedInThroughGh || liveSignIn, token);
  const intent = readIntent(p);
  return thisMacRows({
    path,
    plan,
    forge: teamForge(p, plan, intent),
    signIn: signInTools(readPackRequirements(p, plan.team.slug)),
    // A whole run that ends ok clears the intent, so one on disk is a choice made since (a team created from Settings): the coming run sets its rows up.
    ranOk: state.run?.ok === true && intent === null,
    cltInstalled: isReady(rows, "tool.clt"), cltOutdated: cltOutdated(rows),
    prepare: macosPrepare(p),
    backup,
    homeRemote: remote,
    originUnsupported: anyOrigin !== null && origin === null,
    ghSignedIn: signedInThroughGh,
    githubSignIn,
    githubReady: github.ready,
    githubStored: github.stored,
    githubClientId: clientId,
    repoRoot: repoRootInputs(p, intent),
  });
}

export type PlanMode = "plan" | "status";

export interface FormOptions {
  /** Only these sections. Without it the form is whole: every section, the stage, what paused, and Finish once nothing blocks it. */
  sections?: readonly FormSection[];
  secrets: SecretPresence;
  orgs: string[];
  plan?: (mode: PlanMode) => Promise<Plan>;
  /** The forge the create section reads; that section is left out without it. */
  create?: CreateChoice;
  /** rt's stored GitHub token; the real store when omitted. */
  githubToken?: () => Promise<string | null>;
  /** Overrides the build's OAuth client id. */
  githubClientId?: string;
}

/**
 * A whole read decides Finish first, then builds every section and the stage
 * from the plan the Mac reads from then on (status mode once finished), so the
 * next read lands on the same screen. `requiredMissing` is not read for
 * Finish: a row a section draws as done can sit there for good.
 */
export async function composeForm(p: Probes, opts: FormOptions): Promise<SetupForm> {
  const wanted = opts.sections ?? FORM_SECTIONS;
  const state = readSetupState(p);
  const plans = new Map<PlanMode, Promise<Plan>>();
  const planFor = (mode: PlanMode): Promise<Plan> => {
    let planned = plans.get(mode);
    if (!planned) {
      planned = opts.plan?.(mode) ?? composePlan({ p, secrets: opts.secrets, ci: p.env.CI === "true", mode, orgs: opts.orgs });
      plans.set(mode, planned);
    }
    return planned;
  };
  const finished = isSetupFinished(state) || (opts.sections === undefined && (await finishOnRead(p, state, planFor)));
  const intent = readIntent(p);
  // Sorted as `orgRefFromIntent` sorts: `listOrgs` returns directory order, and the form must name the org the plan reads.
  const clones: Clone[] = [...opts.orgs].sort().map((slug) => ({ slug, record: readTeamLocal(p, slug) }));
  const joined = joinedClone(p, clones);
  const path = formPath({
    intent,
    joined: clones.some((c) => c.record.joinedByRt),
    created: clones.some((c) => c.record.createdByRt),
    orgs: opts.orgs,
    ranOrFinished: state.run !== undefined || finished,
  });
  const plan = () => planFor(finished ? "status" : "plan");

  const permissions = wanted.includes("macos") ? await fetchPermissions(p.tray) : null;
  const sections: SetupForm["sections"] = {};
  if (wanted.includes("macos")) sections.macos = await macosSection(p, permissions);
  if (wanted.includes("invite")) sections.invite = await inviteSection(p, opts.secrets);
  if (wanted.includes("restore")) sections.restore = await restoreSection(p, opts.githubToken ?? (() => readStoredGitHubToken(p)), opts.githubClientId ?? GITHUB_OAUTH_CLIENT_ID);
  if (wanted.includes("connect")) sections.connect = await connectSection(p, await plan(), opts.orgs, path ?? "solo");
  if (wanted.includes("this-mac")) sections.thisMac = await thisMacSection(p, await plan(), path ?? "solo", state, opts.githubToken ?? (() => readStoredGitHubToken(p)), opts.githubClientId ?? GITHUB_OAUTH_CLIENT_ID);
  if (wanted.includes("tools")) sections.tools = toolsSection(p, await plan()).rows;
  if (wanted.includes("create") && opts.create) sections.create = await createSection(p, opts.secrets, opts.create);
  const form: SetupForm = {
    path,
    team: formTeam(intent, joined?.clone),
    stage: null,
    sections,
    continueReady: allAnswered(sections.connect),
    continueNote: continueNote(path),
    startReady: allAnswered(sections.thisMac),
    start: startButton(
      path,
      state.run?.ok === true && intent === null,
      sections.thisMac ?? [],
      new Set(sections.thisMac ? planRows(await plan()).filter(runFixes).map((r) => r.id) : []),
    ),
    paused: null,
    home: homeApp(path),
    ...(sections.tools ? { tools: toolsForm(sections.tools) } : {}),
  };
  if (opts.sections !== undefined) return form;

  const run = state.run;
  const loginItems = permissionRows(permissions, null).find((r) => r.id === "perm.login-items");
  const clt = run?.failed ? planRows(await plan()).find((r) => r.id === "tool.clt") : undefined;
  const paused = pausedFor(run, { events: run?.failed ? p.readFile(applyEventsPath(p.home)) : null, loginItems, clt });
  const tools = finished ? toolsSection(p, await plan()) : null;
  const stage = formStage({
    finished,
    path,
    macosDone: allAnswered(sections.macos),
    join: intent?.mode === "join" ? "unredeemed" : (joined?.approval.kind ?? null),
    run,
    connectDone: allAnswered(sections.connect),
    thisMacDone: allAnswered(sections.thisMac),
    needsRun: finished && needsRun(await plan()),
    ...(tools?.stage ?? { onlyTeamTools: false, toolsOpen: false, toolsUnacked: false }),
  });
  const notice = orgNotice(await plan());
  if (stage === "tools" && tools) return { ...form, ...notice, stage, paused, sections: { ...sections, tools: tools.rows }, tools: toolsForm(tools.rows) };
  return { ...form, ...notice, stage, paused };
}

/**
 * Finish after a run that ended ok, once Install has run and nothing blocks
 * Finish: the same test the run's own finish makes. Install's stamp guards a
 * run record that outlived it. False when the write fails, so the read stays
 * on the unfinished screens.
 */
async function finishOnRead(p: Probes, state: SetupState, planFor: (mode: PlanMode) => Promise<Plan>): Promise<boolean> {
  if (state.run?.ok !== true || !installHasRun(state)) return false;
  if ((await planFor("plan")).finishBlockedBy.length > 0) return false;
  try {
    markSetupFinished(p);
    return true;
  } catch (err) {
    warn("setup.form", `setup not marked finished: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}
