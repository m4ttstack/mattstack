/**
 * `rt team create` scaffolds the local team zone (~/.mattstack/orgs/<slug>)
 * as a fresh git repo whose data branch holds its starter settings, plus a
 * local `main` holding only the marker that points at it, but never pushes:
 * Install's `team.create` step owns the push, via `publishTeam`, which
 * pushes the pointer after the data branch.
 *
 * Every step below checks whether a previous attempt already got that far
 * before doing it again, so a failure partway through (network blip on
 * `git init`, a denied `git remote add`) leaves a zone a re-run can finish
 * rather than a permanent `team-exists` wall or a silently empty remote.
 */

import { applyEdits, modify, parse } from "jsonc-parser";
import { orgStoreFile } from "./org-store.ts";
import { DATA_README, DATA_README_REL, markerState, ORG_LAYOUT, parseMarker, POINTER_REL, pointerText } from "./org-marker.ts";
import { checkedOutBranch } from "./org-branch.ts";
import { dataBranchRefspec, DEFAULT_DATA_BRANCH, POINTER_BRANCH } from "./org-data-branch.ts";
import { publishTeam } from "./publish.ts";
import { confirmedForgeHost, storedForgeToken } from "./stored-forge-token.ts";
import { dirname, join } from "path";
import { type AgeKeySeam, createRealAgeKeySeam, ensureAgeKey, renderSopsYamlFor } from "../home/age-key.ts";
import { TEAM_PATH_REGEX } from "../secrets/team-store.ts";
import { forgeArgv, forgeLogin } from "./forge.ts";
import { assertOnlyTeam } from "./one-team.ts";
import { readTeamLocal, updateTeamLocal } from "./team-local.ts";
import { CommitFailedError, manifestAt, type CommitSignedResult } from "./signing/commit-signed.ts";
import { commitInOrgWhole, type OrgSigning } from "./signing/org-writes.ts";
import { orgIdentityOf } from "./signing/anchor.ts";
import { forgeCall, forgeRefOf } from "./signing/forge-call.ts";
import { parseJson } from "./forge-access.ts";
import { addOwnSigningKey, listSigningKeys } from "./signing/forge-keys.ts";
import { hostname } from "os";
import { gitAt } from "./signing/git.ts";
import { ensureSigningKey, keychainSigner, readSigningKey } from "./signing/keychain-key.ts";
import { commitSignedState, recordSignedOrigin, settleSignedCheckout, signAllScopes } from "./signing/sign-all.ts";
import { PIN_WRITERS, writeRootPin, type PinWrite } from "./signing/root-pin.ts";
import { warn } from "../ui/warn.ts";
import { bareKey, fingerprintOf, type Signer } from "./signing/sshsig.ts";
import { loadTrustRecord } from "./signing/trust-store.ts";
import { SIGNED_LAYOUT } from "./signing/types.ts";
import { CONVERTIBLE_LAYOUT } from "./signed-conversion.ts";
import { UserActionableError } from "../errors.ts";
import { readIntent, writeIntent } from "../setup/intent.ts";
import { gitUsable } from "../setup/home-git.ts";
import type { ExecResult, Probes } from "../setup/probes.ts";
import { forgeFromHost, forgeFromRemote, parseOriginUrl, probeUserSettingsReader, readUserIntegrationOverrides, stripUserinfo } from "../setup/team-settings.ts";
import { mayOfferTokenToHost, storedTokenRefusal, tokenLookupRemoteForHost } from "./forge-token.ts";
import { createForgeRepo, githubTokenLogin, hostMismatch } from "./create-repo.ts";
import { withoutUrls } from "./redact.ts";
import { sameUser } from "../../packages/rt-client/src/settings/active-team.ts";
import { TEAM_NAME_RE } from "../settings/stores.ts";
import { assertNotRealStoreInTest } from "../../packages/rt-client/src/test-isolation.ts";
import { assertTeamName } from "./team-names.ts";
import { slugify } from "./slug.ts";
import { orgDirUnder } from "../rt-paths.ts";

export interface CreateTeamOpts {
  name: string;
  remote: string | null;
  createRepoOwner?: string;
  others: boolean;
  /** The first team folder; defaults to the org slug or team-<slug>. */
  firstTeam?: string;
  /** Create `<namespace>/mattstack-team-<slug>` on this forge with the token rt holds for its host. */
  forgeRepo?: { provider: "github" | "gitlab"; host: string; namespace: string };
}

export interface CreateTeamResult {
  slug: string;
  team: string;
  name: string;
  remote: string;
  dir: string;
  /** False when the clone was already scaffolded; deferred roles may still be written. */
  created: boolean;
  /** Files and intent are on disk but no git ran: CLT was absent, so the
   *  Install re-run owns init/remote/commit once the checklist installs it. */
  gitDeferred?: true;
  /** The creator's forge login is not known yet. */
  rolesDeferred?: true;
  /** Why this Mac's signing key is not on the creator's forge account yet; until it is, their own Macs hold what it signs. */
  keyUnregistered?: string;
}

/** The creator's signer and the forge's signing keys for them, used when a new org starts at a signed layout. */
export interface CreateSigning {
  /** Makes this Mac's signing key when it has none. */
  signer(username: string): Promise<Signer>;
  /** This Mac's signing public key, or null when it has none; never makes one. */
  ownKey(): Promise<string | null>;
  forgeKeys(p: Probes, remote: string, username: string): Promise<string[] | "unknown">;
  /** Adds `publicKey` to the creator's own forge account as a signing key, as `rt team keys register` does. */
  registerKey(p: Probes, remote: string, username: string, publicKey: string): Promise<"added" | { refused: string }>;
  /** Pins the org's first signed commit in the forge setting a recovery from a Mac with no trust record walks from. */
  pinRoot?(p: Probes, remote: string, commit: string): Promise<PinWrite>;
}

export interface CreateTeamSeams {
  forgeLogin: typeof forgeLogin;
  forgeToken: typeof storedForgeToken;
  /** The layout a new org starts at; ORG_LAYOUT unless a test forces another. */
  layout?: number;
  signing?: CreateSigning;
}

/** The signing key lives in the same keychain as the age key, so it goes through the seam create already takes for that. */
function keychainCreateSigning(seam: AgeKeySeam): CreateSigning {
  return {
    async signer(username) {
      await ensureSigningKey(seam);
      return keychainSigner(seam, username);
    },
    async ownKey() {
      const read = await readSigningKey(seam);
      return "absent" in read ? null : read.publicKey;
    },
    forgeKeys: forgeListedKeys,
    registerKey: registerForgeKey,
    pinRoot: pinForgeRoot,
  };
}

async function pinForgeRoot(p: Probes, remote: string, commit: string): Promise<PinWrite> {
  const ref = forgeRefOf(remote, await storedForgeToken(p, remote));
  return ref === null ? { refused: "rt has no forge token for this org's host" } : writeRootPin(p, ref, commit);
}

/**
 * Pins the new org's root on the forge. Only someone who can write the pin can (PIN_WRITERS), so a refusal leaves the org as it is and says how to pin
 * it later; until then a recovery from a Mac with no trust record refuses.
 */
async function pinNewRoot(p: Probes, slug: string, remote: string, commit: string, signing: CreateSigning): Promise<void> {
  if (signing.pinRoot === undefined) return;
  const pinned = await signing.pinRoot(p, remote, commit).catch((err: unknown) => ({ refused: err instanceof Error ? err.message : String(err) }));
  if (pinned === "written") return;
  if ("unsupported" in pinned) {
    warn("team", `the forge keeps no root pin for this org: ${pinned.unsupported}`, {
      show: { title: "This org's forge keeps no root pin", hint: `${pinned.unsupported}. A recovery of this org will need a Mac that trusts its signed data` },
    });
    return;
  }
  warn("team", `rt could not pin the org's signed root ${commit} on the forge: ${pinned.refused}`, {
    show: { title: "rt could not pin the org's first signed commit on the forge", hint: `${pinned.refused}. Someone who can write it pins it (${PIN_WRITERS}), so a recovery from a Mac with no trust record can check the history`, next: `rt team pin-root --team ${slug}` },
  });
}

async function registerForgeKey(p: Probes, remote: string, username: string, publicKey: string): Promise<"added" | { refused: string }> {
  const ref = forgeRefOf(remote, await storedForgeToken(p, remote));
  if (ref === null) return { refused: "rt has no forge token for this org's host" };
  // The key goes on the signed-in account, which must be the creator's, as rt team keys register checks.
  const me = await forgeCall(p, ref, { method: "GET", path: "user" });
  const body = me.code === 0 ? (parseJson(me.stdout) as { login?: unknown; username?: unknown } | null) : null;
  const login = ref.provider === "github" ? body?.login : body?.username;
  if (typeof login !== "string" || login === "") return { refused: "rt could not read which forge account this Mac is signed in to" };
  if (!sameUser(login, username)) return { refused: `this Mac's forge sign-in is ${login}, not ${username}` };
  const added = await addOwnSigningKey(p, ref, `mattstack ${hostname().replace(/\.local$/i, "")}`, publicKey);
  if (!("refused" in added)) return "added";
  return { refused: added.scope ? "this Mac's forge token can't add signing keys" : added.refused };
}

async function forgeListedKeys(p: Probes, remote: string, username: string): Promise<string[] | "unknown"> {
  const ref = forgeRefOf(remote, await storedForgeToken(p, remote));
  return ref === null ? "unknown" : listSigningKeys(p, ref, username);
}

const REAL_SEAMS: CreateTeamSeams = { forgeLogin, forgeToken: storedForgeToken };

type SignedCreate = { layout: number; signing: CreateSigning };
const signedCreate = (seams: Pick<CreateTeamSeams, "layout" | "signing">, keychain: AgeKeySeam): SignedCreate => ({ layout: seams.layout ?? ORG_LAYOUT, signing: seams.signing ?? keychainCreateSigning(keychain) });
const JSONC_EDIT = { formattingOptions: { insertSpaces: true, tabSize: 2 } };
const ORG_STORE_RELATIVE = "mattstack/org/settings.org.jsonc";
const teamStoreRelative = (team: string) => `mattstack/teams/${team}/settings.team.jsonc`;

function namedAdmins(storeText: string): unknown[] {
  const current = parse(storeText, [], { allowTrailingComma: true }) as Record<string, unknown> | undefined;
  const admins = (current?.["mattstack.org"] as { admins?: unknown } | undefined)?.admins;
  return Array.isArray(admins) ? admins : [];
}

function namesAdmin(storeText: string, username: string): boolean {
  return namedAdmins(storeText).some((admin) => typeof admin === "string" && sameUser(admin, username));
}

/** Existing admins are authoritative, including on a create rerun. */
export function withCreator(storeText: string, team: string, creator: { username: string; agePublicKey?: string }): string {
  if (namedAdmins(storeText).length > 0) return storeText;
  const roles = { admins: [creator.username], teams: { [team]: { owners: [creator.username] } } };
  const entry = { username: creator.username, ...(creator.agePublicKey ? { agePublicKey: creator.agePublicKey } : {}), teams: [team] };
  const withRoles = applyEdits(storeText, modify(storeText, ["mattstack.org"], roles, JSONC_EDIT));
  return applyEdits(withRoles, modify(withRoles, ["mattstack.roster"], [entry], JSONC_EDIT));
}

async function creatorUsername(p: Probes, slug: string, remote: string, seams: CreateTeamSeams): Promise<string | null> {
  const recorded = readTeamLocal(p, slug).forgeUsername;
  if (recorded) return recorded;
  const forge = forgeFromRemote(remote);
  if (!forge) return p.env.USER ?? null;
  // The token seam setup passes is not gated, and glab would hand it to whatever host the remote names.
  const withheld = storedTokenRefusal(remote, confirmedForgeHost(p)) !== null;
  return seams.forgeLogin(p, forge.provider, forge.host, withheld ? null : await seams.forgeToken(p, remote));
}

/** False when the paths held nothing new to commit. A scope the commit cannot sign throws `org-commit-held` with its files left uncommitted. */
export async function commitFiles(p: Probes, slug: string, paths: string[], message: string, o: { signing?: OrgSigning } = {}): Promise<boolean> {
  const cwd = orgDirUnder(p.home, slug);
  const add = await p.exec(["git", "add", "--", ...paths], { cwd });
  if (add.code !== 0) {
    await unstage(p, cwd, paths);
    throw gitStepError("git-add-failed", "git add", add);
  }
  const diff = await p.exec(["git", "diff", "--cached", "--quiet", "--", ...paths], { cwd });
  if (diff.code === 0) return false;
  if (diff.code !== 1) {
    await unstage(p, cwd, paths);
    throw gitStepError("git-commit-failed", "git diff", diff);
  }
  let made: CommitSignedResult;
  try {
    made = await commitInOrgWhole(p, slug, { message, paths, ...(o.signing === undefined ? {} : { signing: o.signing }) });
  } catch (err) {
    await unstage(p, cwd, paths);
    if (err instanceof CommitFailedError) throw gitStepError("git-commit-failed", "git commit", err.result);
    throw err;
  }
  // The staged diff above was not empty, so a commit that made nothing failed, whatever git printed.
  if (made.commit === null) {
    await unstage(p, cwd, paths);
    throw gitStepError("git-commit-failed", "git commit", { code: 1, stdout: "", stderr: "git commit made no commit" });
  }
  return true;
}

/** Staged files left behind make `rt skills sync` refuse on the clone; a clone with no commit yet has no HEAD to reset to. */
async function unstage(p: Probes, cwd: string, paths: string[]): Promise<void> {
  const reset = await p.exec(["git", "reset", "-q", "--", ...paths], { cwd });
  if (reset.code !== 0) await p.exec(["git", "rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", ...paths], { cwd });
}

async function commitCreator(p: Probes, slug: string, username: string): Promise<void> {
  await commitFiles(p, slug, [ORG_STORE_RELATIVE], `team: ${username} is the ${slug} org's admin`);
}

/** Only this Mac's pending create may claim or finish its creator's role commit. */
export async function claimPendingAdmin(p: Probes, slug: string, username: string, token: string | null, seams: Pick<CreateTeamSeams, "layout" | "signing"> = {}, ageKeySeam: AgeKeySeam = createRealAgeKeySeam()): Promise<{ claimed: boolean; published: boolean; detail?: string; keyUnregistered?: string }> {
  const signed = signedCreate(seams, ageKeySeam);
  const pending = readTeamLocal(p, slug).creatorPending;
  if (!pending) return { claimed: false, published: false };
  const file = orgStoreFile(p.home, slug);
  const before = p.readFile(file);
  if (before === null) return { claimed: false, published: false };
  const after = withCreator(before, pending.team, { username, ...(pending.agePublicKey ? { agePublicKey: pending.agePublicKey } : {}) });
  if (after === before && !namesAdmin(before, username)) {
    updateTeamLocal(p, slug, { creatorPending: undefined });
    return { claimed: false, published: false };
  }
  if (after !== before) p.writeFile(file, after);
  try {
    const origin = readExistingOrigin(p, orgDirUnder(p.home, slug));
    if (!origin) throw new UserActionableError("no-team-remote", "Your org has no repo to publish to");
    const scaffolded = (await scaffoldInHead(p, slug, pending.team)) ? undefined : await completeScaffold(p, slug, pending.team, readIntent(p)?.team?.name ?? slug, origin, pending.agePublicKey, signed, username);
    await commitCreator(p, slug, username);
    const keyUnregistered = (await finishSigning(p, slug, username, origin, signed)) ?? scaffolded;
    await buildPointer(p, orgDirUnder(p.home, slug));
    updateTeamLocal(p, slug, { creatorPending: undefined });
    await publishTeam(p, slug, null, { token, tokenRemote: origin });
    return { claimed: true, published: true, ...(keyUnregistered === undefined ? {} : { keyUnregistered }) };
  } catch (err) {
    return { claimed: true, published: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

/** The marker in HEAD proves that the scoped scaffold commit completed. */
const SCAFFOLD_MARKER = join("mattstack", "mattstack.jsonc");
const ORG_SETTINGS_HEADER = "// mattstack org settings, shared by every team. Created by `rt team create`. JSONC: comments and trailing commas are fine.\n";
const TEAM_SETTINGS_HEADER = "// mattstack team settings. Created by `rt team create`. JSONC: comments and trailing commas are fine.\n";

/** The first team is named after the org unless that is not a folder name a team may have. */
export function defaultTeamName(orgSlug: string): string {
  return TEAM_NAME_RE.test(orgSlug) ? orgSlug : `team-${orgSlug}`;
}

/**
 * The scaffold's tracked files, keyed by path relative to the clone root.
 * `recipients` seeds `.sops.yaml` at creation so a fresh org never passes
 * through a zero-recipient state.
 *
 * `board.projects` is deliberately not written: a present value claims repos
 * for the team's pack.
 */
export function scaffoldFiles(slug: string, name: string, remote: string, recipients: string[] = [], team: string = defaultTeamName(slug), layout: number = ORG_LAYOUT): Record<string, string> {
  const forge = forgeFromRemote(remote);

  const orgSettings: Record<string, unknown> = { "mattstack.integrations": { forge } };
  if (forge?.provider === "gitlab") orgSettings["board.gitlabHost"] = forge.host;
  const teamSettings = { "board.title": name };
  const marketplace = { name: slug, owner: { name }, plugins: [] };

  return {
    [SCAFFOLD_MARKER]: `${JSON.stringify({ role: "org", org: slug, layout, dataBranch: DEFAULT_DATA_BRANCH }, null, 2)}\n`,
    [ORG_STORE_RELATIVE]: `${ORG_SETTINGS_HEADER}${JSON.stringify(orgSettings, null, 2)}\n`,
    [teamStoreRelative(team)]: `${TEAM_SETTINGS_HEADER}${JSON.stringify(teamSettings, null, 2)}\n`,
    ".claude-plugin/marketplace.json": `${JSON.stringify(marketplace, null, 2)}\n`,
    ".sops.yaml": renderSopsYamlFor(TEAM_PATH_REGEX, recipients),
    ".gitignore": "mattstack/org/secrets/*.tmp\nmattstack/org/admin-secrets/*.tmp\n.DS_Store\n",
    [DATA_README_REL]: DATA_README,
  };
}

async function scaffoldInHead(p: Probes, slug: string, team: string): Promise<boolean> {
  const cwd = orgDirUnder(p.home, slug);
  for (const path of Object.keys(scaffoldFiles(slug, slug, "", [], team))) {
    if ((await p.exec(["git", "cat-file", "-e", `HEAD:${path}`], { cwd })).code !== 0) return false;
  }
  return true;
}

function writeScaffoldFiles(p: Probes, dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, path);
    if (p.exists(file)) continue;
    p.mkdirp(dirname(file));
    p.writeFile(file, content);
  }
}

/**
 * At a signed layout the first commit is the signed one when the creator is known. A creator not known yet gets an
 * unsigned scaffold at the last unsigned layout, which `finishSigning` signs once the claim names them.
 */
async function completeScaffold(p: Probes, slug: string, team: string, name: string, remote: string, publicKey: string | undefined, signed: SignedCreate, creator: string | null): Promise<string | undefined> {
  const cwd = orgDirUnder(p.home, slug);
  const signs = signed.layout >= SIGNED_LAYOUT;
  const files = scaffoldFiles(slug, name, remote, publicKey ? [publicKey] : [], team, signs ? CONVERTIBLE_LAYOUT : signed.layout);
  writeScaffoldFiles(p, cwd, files);
  if (!signs || creator === null) {
    if (signs) updateTeamLocal(p, slug, { signingPending: true });
    await commitFiles(p, slug, Object.keys(files), `team: scaffold ${slug}`);
    return undefined;
  }
  const add = await p.exec(["git", "add", "--", ...Object.keys(files)], { cwd });
  if (add.code !== 0) throw gitStepError("git-add-failed", "git add", add);
  return signNewOrg(p, slug, creator, remote, signed.signing, Object.keys(files));
}

function orgIdentityFor(remote: string): { host: string; path: string } {
  const identity = orgIdentityOf(remote);
  if (identity === null) {
    throw new UserActionableError("create-unsigned-remote", "rt signs an org's data only on a GitHub or GitLab repo", {}, {
      why: "Every Mac in the org checks signatures against the keys the forge lists, so the org needs a forge repo.",
      next: "rt team create <name> --remote <GitHub or GitLab url>",
    });
  }
  return identity;
}

/**
 * Signs HEAD, plus the checkout's copy of the `scaffold` paths rt just wrote, into one commit with the creator's key and
 * writes this Mac's trust record, then puts the key on the creator's forge account, which every Mac (theirs too) checks
 * it against. Nothing else staged is signed. Returns why the key did not go on the forge.
 */
async function signNewOrg(p: Probes, slug: string, username: string, remote: string, signing: CreateSigning, scaffold: string[] = []): Promise<string | undefined> {
  const cwd = orgDirUnder(p.home, slug);
  const identity = orgIdentityFor(remote);
  updateTeamLocal(p, slug, { signingPending: true });
  const signer = await signing.signer(username);
  const listed = await signing.forgeKeys(p, remote, username);
  // The new org's first state is trusted through this Mac's own record, so the creator's key goes in whether or not the forge lists it yet.
  const keys = { [username]: [...new Set([...(listed === "unknown" ? [] : listed.map(bareKey)), bareKey(signer.publicKey)])] };
  const branch = (await checkedOutBranch(p, cwd)) ?? DEFAULT_DATA_BRANCH;
  const git = gitAt(cwd);
  const head = await git.run(["rev-parse", "--verify", "-q", "HEAD"]);
  const parent = head.code === 0 ? head.stdout.trim() : null;
  const { tree, from } = await signAllScopes({ git, base: parent, add: scaffold, identity, branch, signer, keys, markerLayout: SIGNED_LAYOUT });
  let commit: string;
  try {
    commit = await commitSignedState(git, cwd, `team: sign the ${slug} org's data`, { tree, branch, parent, from });
  } catch (err) {
    throw gitStepError("git-commit-failed", "git commit", { code: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) });
  }
  // On record as pending before trust is, so a stop between the two still registers the key on the next run.
  const onForge = listed !== "unknown" && listed.map(bareKey).includes(bareKey(signer.publicKey));
  const key = bareKey(signer.publicKey);
  if (!onForge) updateTeamLocal(p, slug, { keyRegistrationPending: key });
  await recordSignedOrigin({ git, org: slug, identity, branch, commit });
  // Pinned while signing is still on record as pending, so a stop before the pin is retried by the next run.
  await pinNewRoot(p, slug, remote, commit, signing);
  updateTeamLocal(p, slug, { signingPending: undefined });
  return settleKey(p, slug, key, await registerUnlisted(p, remote, username, signer.publicKey, signing, listed));
}

/** Keeps a refused registration of `key` on record, so the next create or setup run asks again; returns why it was refused. */
function settleKey(p: Probes, slug: string, key: string, refused: string | undefined): string | undefined {
  updateTeamLocal(p, slug, { keyRegistrationPending: refused === undefined ? undefined : key });
  return refused;
}

/**
 * Asks the forge again for the key a refused registration left pending: the key that signed the org, whatever key this
 * Mac holds now. An older rt's record names no key, so it falls back to this Mac's own, and says why when there is none.
 */
async function retryRegistration(p: Probes, slug: string, remote: string, username: string, signing: CreateSigning, pending: string | true): Promise<string | undefined> {
  const key = pending === true ? await signing.ownKey() : pending;
  if (key === null) return "This Mac no longer holds the signing key that signed the org, so rt cannot put it on the forge. Register this Mac's key with rt team keys register.";
  return settleKey(p, slug, bareKey(key), await registerUnlisted(p, remote, username, key, signing));
}

/** Puts `publicKey` on the creator's forge account unless the forge already lists it; returns why that did not happen. */
async function registerUnlisted(p: Probes, remote: string, username: string, publicKey: string, signing: CreateSigning, listed?: string[] | "unknown"): Promise<string | undefined> {
  const known = listed ?? (await signing.forgeKeys(p, remote, username));
  if (known !== "unknown" && known.map(bareKey).includes(bareKey(publicKey))) return undefined;
  const registered = await signing.registerKey(p, remote, username, publicKey).catch((err: unknown) => ({ refused: err instanceof Error ? err.message : String(err) }));
  return registered === "added" ? undefined : registered.refused;
}

/**
 * Finishes only this Mac's own create (`signingPending`), once the creator is known: signs an org still unsigned at
 * HEAD, or records the signed commit a stopped run made. That record is written only when HEAD is not on origin yet and
 * its org link is signed with this Mac's key for the creator, so fetched state is never recorded unchecked.
 */
async function finishSigning(p: Probes, slug: string, username: string, remote: string, signed: SignedCreate): Promise<string | undefined> {
  if (signed.layout < SIGNED_LAYOUT) return undefined;
  const local = readTeamLocal(p, slug);
  if (local.signingPending !== true) {
    if (local.keyRegistrationPending === undefined) return undefined;
    return retryRegistration(p, slug, remote, username, signed.signing, local.keyRegistrationPending);
  }
  const cwd = orgDirUnder(p.home, slug);
  const marker = await p.exec(["git", "show", `HEAD:${SCAFFOLD_MARKER}`], { cwd });
  const atHead = marker.code === 0 ? markerLayoutOf(marker.stdout) : null;
  if (atHead === null || atHead < SIGNED_LAYOUT) return signNewOrg(p, slug, username, remote, signed.signing);
  const branch = (await checkedOutBranch(p, cwd)) ?? DEFAULT_DATA_BRANCH;
  const recorded = loadTrustRecord(slug, branch, p.home);
  if (recorded !== null) {
    // A stop after the record and before the pin: the record starts at the org's signed root.
    await pinNewRoot(p, slug, remote, recorded.state.start, signed.signing);
    updateTeamLocal(p, slug, { signingPending: undefined });
    // The org is signed and recorded; a registration a stop cut short is still settled.
    if (local.keyRegistrationPending === undefined) return undefined;
    return retryRegistration(p, slug, remote, username, signed.signing, local.keyRegistrationPending);
  }
  const head = await p.exec(["git", "rev-parse", "HEAD"], { cwd });
  if (head.code !== 0) throw gitStepError("git-commit-failed", "git rev-parse HEAD", head);
  // A stop between the branch moving and the copy following leaves the copy behind; it catches up first.
  await settleSignedCheckout(gitAt(cwd), { branch, commit: head.stdout.trim() });
  const onOrigin = await p.exec(["git", "branch", "-r", "--contains", head.stdout.trim()], { cwd });
  if (onOrigin.code !== 0 || onOrigin.stdout.trim() !== "") return;
  const org = await manifestAt(gitAt(cwd), head.stdout.trim(), "org");
  const mine = await signed.signing.ownKey();
  if (org === null || mine === null || !sameUser(org.body.signer.username, username) || org.body.signer.fingerprint !== (await fingerprintOf(mine))) return;
  await recordSignedOrigin({ git: gitAt(cwd), org: slug, identity: orgIdentityFor(remote), branch, commit: head.stdout.trim() });
  await pinNewRoot(p, slug, remote, head.stdout.trim(), signed.signing);
  updateTeamLocal(p, slug, { signingPending: undefined });
  return settleKey(p, slug, bareKey(mine), await registerUnlisted(p, remote, username, mine, signed.signing));
}

/** `main`'s pointer carries the marker's layout, so at a signed layout it waits until the org is signed. */
function pointerReady(signed: SignedCreate, creator: string | null): boolean {
  return signed.layout < SIGNED_LAYOUT || creator !== null;
}

function markerLayoutOf(text: string): number | null {
  const parsed = parseMarker(text);
  return parsed.kind === "org" ? parsed.layout : null;
}

/**
 * Makes `main` from scratch holding only the committed marker, through git's
 * object plumbing so the data branch's index and files are never touched and
 * a failure part way leaves no branch behind. Skipped when the clone is not
 * on the marker's data branch, already has a `main`, or already fetches the
 * data branch alone (its pointer is pushed).
 */
async function buildPointer(p: Probes, cwd: string): Promise<void> {
  const own = markerState(p, cwd);
  if (own.kind !== "org" || own.dataBranch === null) return;
  if ((await checkedOutBranch(p, cwd)) !== own.dataBranch) return;
  if ((await p.exec(["git", "rev-parse", "--verify", "-q", `refs/heads/${POINTER_BRANCH}`], { cwd })).code === 0) return;
  const fetch = await p.exec(["git", "config", "--get-all", "remote.origin.fetch"], { cwd });
  if (fetch.stdout.trim() === dataBranchRefspec(own.dataBranch)) return;
  const object = async (step: string, argv: string[], input?: string): Promise<string> => {
    const result = await p.exec(argv, { cwd, ...(input !== undefined ? { input } : {}) });
    const id = result.stdout.trim();
    if (result.code !== 0 || id === "") throw gitStepError("git-pointer-failed", step, result);
    return id;
  };
  const blob = await object("git hash-object", ["git", "hash-object", "-w", "--stdin"], pointerText(own.org, own.dataBranch, own.layout));
  const root = await object("git mktree", ["git", "mktree"], `100644 blob ${blob}\t${POINTER_REL}\n`);
  const commit = await object("git commit-tree", ["git", "commit-tree", root, "-m", `team: ${POINTER_BRANCH} points at the ${own.dataBranch} branch`]);
  const ref = await p.exec(["git", "update-ref", `refs/heads/${POINTER_BRANCH}`, commit, ""], { cwd });
  if (ref.code !== 0) throw gitStepError("git-pointer-failed", "git update-ref", ref);
}

function readExistingOrigin(p: Probes, dir: string): string | null {
  const raw = p.readFile(join(dir, ".git", "config"));
  return raw !== null ? parseOriginUrl(raw) : null;
}

const GIT_STEP_TITLE: Record<string, string> = {
  "git-init-failed": "rt could not start the team repo",
  "git-remote-failed": "rt could not point the team repo at its remote",
  "git-add-failed": "rt could not stage the team repo's files",
  "git-commit-failed": "rt could not make the team repo's first commit",
  "git-pointer-failed": "rt could not start the org's main branch",
};

/** Every git-step failure becomes one of these, never a plain `Error` that would surface as an unhandled crash instead of a renderable message. */
function gitStepError(code: string, step: string, result: ExecResult): UserActionableError {
  return new UserActionableError(code, GIT_STEP_TITLE[code] ?? "rt could not set up the team repo", {}, {
    log: `${step} failed (exit ${result.code}): ${withoutUrls(`${result.stdout}\n${result.stderr}`.trim())}`,
  });
}

/**
 * A prior attempt may have already created the gh repo and then failed on a
 * later, purely-local step (git init, a scaffold write) before `.git/config`
 * ever recorded it: reuse that URL from the runtime intent instead of
 * calling `gh repo create` again, which fails outright once the repo
 * already exists remotely. The intent is written the moment gh succeeds
 * (before any filesystem mutation to the zone), so this is the durable
 * checkpoint a resume reads, not `.git/config`.
 */
function cachedRemoteFromIntent(p: Probes, slug: string): string | null {
  const intent = readIntent(p);
  return intent?.mode === "create" && intent.team?.slug === slug ? (intent.team.remote ?? null) : null;
}

const teamRepoName = (slug: string) => `mattstack-team-${slug}`;

/** A token goes only to github.com, gitlab.com, or the host `rt setup gitlab connect --host` confirmed. */
async function createOnForge(p: Probes, slug: string, name: string, forge: NonNullable<CreateTeamOpts["forgeRepo"]>, seams: CreateTeamSeams): Promise<string> {
  if (forgeFromHost(forge.host)?.provider !== forge.provider) throw hostMismatch(forge.host, forge.provider, `rt team create ${name} --forge ${forge.provider} --group ${forge.namespace}`);
  const confirmedHost = readUserIntegrationOverrides({ read: probeUserSettingsReader(p) }).forgeHost;
  const token = mayOfferTokenToHost(forge.host, confirmedHost) ? await seams.forgeToken(p, tokenLookupRemoteForHost(forge.host)) : null;
  if (!token) {
    if (forge.provider === "github") return createWithGh(p, slug, forge.namespace);
    throw new UserActionableError("create-repo-no-token", `rt has no GitLab token for ${forge.host}`, {}, {
      why: "Connect your GitLab account, then create the team again.",
      next: forge.host === "gitlab.com" ? "rt setup gitlab connect" : `rt setup gitlab connect --host ${forge.host}`,
    });
  }
  const login = forge.provider === "github" ? await githubTokenLogin(p, token) : null;
  return (await createForgeRepo(p, { ...forge, name: teamRepoName(slug), token, login })).remote;
}

async function resolveRemote(p: Probes, slug: string, opts: CreateTeamOpts, seams: CreateTeamSeams): Promise<string> {
  if (opts.remote) return opts.remote;

  const cached = cachedRemoteFromIntent(p, slug);
  if (cached) return cached;

  let url: string;
  if (opts.forgeRepo) url = await createOnForge(p, slug, opts.name, opts.forgeRepo, seams);
  else if (opts.createRepoOwner) url = await createWithGh(p, slug, opts.createRepoOwner);
  else {
    throw new UserActionableError("remote-required", "The team needs a repo", {}, {
      why: "Give rt the address of an empty repo, or let it create one on GitHub or GitLab.",
      next: "rt team create <name> --remote <url>",
    });
  }

  // Provenance, recorded at the one moment it is knowable: rt just created
  // this remote. It confers no rights: it only lets the membership permission
  // be OFFERED later, so rt never asks whether it should administer a repo it
  // was merely pointed at. The permission itself stays off until a
  // human grants it.
  // Clears a stale joinedByRt from an earlier joined-then-deleted clone of
  // this same slug: updateTeamLocal merges, so an unset field here would
  // leave both flags true and this brand-new team pull-only from birth.
  updateTeamLocal(p, slug, { createdByRt: true, joinedByRt: false });

  writeIntent(p, { v: 1, at: p.now().toISOString(), mode: "create", team: { slug, name: opts.name, remote: url, others: opts.others, ...(opts.firstTeam ? { firstTeam: opts.firstTeam } : {}) } });
  return url;
}

async function createWithGh(p: Probes, slug: string, owner: string): Promise<string> {
  const repoPath = `${owner}/${teamRepoName(slug)}`;
  const result = await p.exec([...forgeArgv(p, "gh"), "repo", "create", repoPath, "--private"]);
  if (result.code !== 0) {
    const text = `${result.stdout}\n${result.stderr}`;
    if (/already exists/i.test(text)) {
      throw new UserActionableError("create-repo-exists", "GitHub already has a repo with this team's name", {}, {
        why: `It is ${repoPath}. Point rt at it instead of creating a new one.`,
        next: "rt team create <name> --remote <its url>",
      });
    }
    throw new UserActionableError("create-repo-failed", "GitHub did not create the team repo", {}, { log: `gh repo create ${repoPath} failed: ${withoutUrls(text.trim())}` });
  }
  const url = result.stdout.split("\n")[0]?.trim();
  if (!url) {
    throw new UserActionableError("create-repo-failed", "GitHub created the team repo but did not say where it is", {}, {
      log: `gh repo create ${repoPath} printed no URL to use as the remote`,
    });
  }
  return url;
}

function recordedFirstTeam(p: Probes, slug: string): string | undefined {
  const intent = readIntent(p);
  return intent?.mode === "create" && intent.team?.slug === slug ? intent.team.firstTeam : undefined;
}

function firstTeamSet(slug: string, first: string | undefined, asked: string): UserActionableError {
  return new UserActionableError("org-first-team-set", first ? `The ${slug} org was started with ${first} as its first team` : `The ${slug} org already has its first team`, {}, {
    why: "Running create again only finishes the org. Add another team to it instead.",
    next: `rt team add ${asked} --owner <username>`,
  });
}

async function inHead(p: Probes, cwd: string, path: string): Promise<boolean> {
  return (await p.exec(["git", "cat-file", "-e", `HEAD:${path}`], { cwd })).code === 0;
}

export async function createTeam(p: Probes, opts: CreateTeamOpts, ageKeySeam: AgeKeySeam = createRealAgeKeySeam(), seams: CreateTeamSeams = REAL_SEAMS): Promise<CreateTeamResult> {
  const slug = slugify(opts.name);
  const signed = signedCreate(seams, ageKeySeam);
  const recorded = recordedFirstTeam(p, slug);
  if (recorded && opts.firstTeam && opts.firstTeam !== recorded) throw firstTeamSet(slug, recorded, opts.firstTeam);
  const team = opts.firstTeam ?? recorded ?? defaultTeamName(slug);
  assertTeamName(team);
  const dir = orgDirUnder(p.home, slug);
  assertNotRealStoreInTest(orgStoreFile(p.home, slug));
  assertOnlyTeam(p, slug);

  const originConfigured = p.exists(dir) ? readExistingOrigin(p, dir) : null;
  if (originConfigured !== null && opts.remote !== null && opts.remote !== originConfigured) {
    throw new UserActionableError("team-exists", `The ${slug} team is already set up here with a different repo`, {}, {
      why: "Use the repo it was created with, or remove the team's folder to start over.",
      log: dir,
    });
  }

  const recordCreator = async (remote: string): Promise<{ needsCommit: boolean; deferred: boolean; username: string | null }> => {
    const file = orgStoreFile(p.home, slug);
    const before = p.readFile(file);
    if (before === null) return { needsCommit: false, deferred: false, username: null };
    const username = await creatorUsername(p, slug, remote, seams);
    const { publicKey } = await ensureAgeKey(ageKeySeam);
    if (username === null) {
      const named = namedAdmins(before).length > 0;
      if (!named) updateTeamLocal(p, slug, { creatorPending: { team, agePublicKey: publicKey } });
      return { needsCommit: false, deferred: !named, username: null };
    }
    const after = withCreator(before, team, { username, agePublicKey: publicKey });
    if (after !== before) p.writeFile(file, after);
    const local = readTeamLocal(p, slug);
    const pending = after !== before ? { team, agePublicKey: publicKey } : namesAdmin(before, username) ? local.creatorPending : undefined;
    if (!local.forgeUsername || local.creatorPending || pending) updateTeamLocal(p, slug, { ...(!local.forgeUsername ? { forgeUsername: username } : {}), creatorPending: pending });
    return { needsCommit: after !== before || pending !== undefined, deferred: false, username };
  };

  const scaffolded = originConfigured !== null && p.exists(join(dir, SCAFFOLD_MARKER))
    ? await scaffoldInHead(p, slug, team)
    : false;
  if (originConfigured !== null && !scaffolded && p.exists(join(dir, SCAFFOLD_MARKER)) && (await inHead(p, dir, SCAFFOLD_MARKER)) && !(await inHead(p, dir, teamStoreRelative(team)))) {
    throw firstTeamSet(slug, recorded, team);
  }
  if (originConfigured !== null && scaffolded) {
    const creator = await recordCreator(originConfigured);
    if (creator.needsCommit && creator.username) {
      await commitCreator(p, slug, creator.username);
      updateTeamLocal(p, slug, { creatorPending: undefined });
    }
    const keyUnregistered = creator.username ? await finishSigning(p, slug, creator.username, originConfigured, signed) : undefined;
    if (pointerReady(signed, creator.username)) await buildPointer(p, dir);
    writeIntent(p, {
      v: 1,
      at: p.now().toISOString(),
      mode: "create",
      team: { slug, name: opts.name, remote: originConfigured, others: opts.others, firstTeam: team },
    });
    return { slug, team, name: opts.name, remote: stripUserinfo(originConfigured), dir, created: false, ...(creator.deferred ? { rolesDeferred: true as const } : {}), ...(keyUnregistered === undefined ? {} : { keyUnregistered }) };
  }

  // Past here the zone is either absent or partially built (dir exists, but
  // not yet fully scaffolded/committed); every step below is a no-op when a
  // prior attempt already got that far.
  const remote = originConfigured ?? (await resolveRemote(p, slug, opts, seams));
  // Refused before anything names the remote, so a rerun with a forge remote is not a "different repo".
  if (signed.layout >= SIGNED_LAYOUT) orgIdentityFor(remote);

  p.mkdirp(dir);

  const { publicKey } = await ensureAgeKey(ageKeySeam);
  const scaffold = scaffoldFiles(slug, opts.name, remote, [publicKey], team, signed.layout >= SIGNED_LAYOUT ? CONVERTIBLE_LAYOUT : signed.layout);
  const writeScaffold = () => writeScaffoldFiles(p, dir, scaffold);
  const recordIntent = () =>
    writeIntent(p, {
      v: 1,
      at: p.now().toISOString(),
      mode: "create",
      team: { slug, name: opts.name, remote, others: opts.others, firstTeam: team },
    });

  // The Team screen reaches here before the checklist installs CLT, when
  // /usr/bin/git is Apple's stub: it fails and pops the install dialog. Leave
  // the zone git-less; Install re-runs this once CLT exists and finishes it.
  if (!p.exists(join(dir, ".git")) && !(await gitUsable(p.exec))) {
    writeScaffold();
    const creator = await recordCreator(remote);
    recordIntent();
    return { slug, team, name: opts.name, remote: stripUserinfo(remote), dir, created: true, gitDeferred: true, ...(creator.deferred ? { rolesDeferred: true as const } : {}) };
  }

  if (!p.exists(join(dir, ".git"))) {
    // Not `git init -b`: git before 2.28 refuses the flag, and a Mac's old Command Line Tools still ship one.
    const initResult = await p.exec(["git", "init"], { cwd: dir });
    if (initResult.code !== 0) throw gitStepError("git-init-failed", "git init", initResult);
    const headResult = await p.exec(["git", "symbolic-ref", "HEAD", `refs/heads/${DEFAULT_DATA_BRANCH}`], { cwd: dir });
    if (headResult.code !== 0) {
      // A retry skips the init once .git exists, so a repo left on git's own first branch would never reach the data branch.
      await p.exec(["rm", "-rf", join(dir, ".git")]);
      throw gitStepError("git-init-failed", `git symbolic-ref HEAD refs/heads/${DEFAULT_DATA_BRANCH}`, headResult);
    }
  }

  if (originConfigured === null) {
    const remoteAddResult = await p.exec(["git", "remote", "add", "origin", remote], { cwd: dir });
    if (remoteAddResult.code !== 0) throw gitStepError("git-remote-failed", "git remote add origin", remoteAddResult);
  }

  writeScaffold();
  const creator = await recordCreator(remote);

  const keyUnregistered = await completeScaffold(p, slug, team, opts.name, remote, publicKey, signed, creator.username);
  if (pointerReady(signed, creator.username)) await buildPointer(p, dir);

  const creatorLocal = readTeamLocal(p, slug);
  if (creatorLocal.forgeUsername && creatorLocal.creatorPending) updateTeamLocal(p, slug, { creatorPending: undefined });
  recordIntent();

  return { slug, team, name: opts.name, remote: stripUserinfo(remote), dir, created: true, ...(creator.deferred ? { rolesDeferred: true as const } : {}), ...(keyUnregistered === undefined ? {} : { keyUnregistered }) };
}
