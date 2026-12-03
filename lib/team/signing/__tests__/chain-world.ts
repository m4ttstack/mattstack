import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { orgWorld } from "../../__tests__/org-world.ts";
import { gitAt, type Git } from "../git.ts";
import { teamGeneration } from "../generation.ts";
import { KEYS_REL, manifestHash, manifestPath, parseManifest, serializeManifest } from "../manifest.ts";
import { scopesAt } from "../scopes.ts";
import { signScope } from "../sign-scope.ts";
import { fileSigner, type Signer } from "../sshsig.ts";
import { SIGNED_LAYOUT, type Access, type LiveChecks, type Manifest, type OrgIdentity, type ScopeId, type Tri } from "../types.ts";
import { makeKey } from "./keys.ts";

type Roles = { owners: string[]; admins: string[]; teams: Record<string, { owners: string[] }> };
type BaseSigners = Record<"dev1" | "dev2" | "dev3" | "owner1", Signer>;

const ORG_STORE = "mattstack/org/settings.org.jsonc";
const MARKER = "mattstack/mattstack.jsonc";

function readJson(root: string, rel: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(join(root, rel), "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function writeJson(root: string, rel: string, value: unknown): void {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), `${JSON.stringify(value, null, 2)}\n`);
}

export function rolesEdit(mutate: (roles: Roles) => void): (root: string) => void {
  return (root) => {
    const store = readJson(root, ORG_STORE);
    const roles = (store["mattstack.org"] ?? { owners: [], admins: [], teams: {} }) as Roles;
    roles.owners ??= [];
    mutate(roles);
    store["mattstack.org"] = roles;
    writeJson(root, ORG_STORE, store);
  };
}

export function keysEdit(mutate: (keys: Record<string, string[]>) => void): (root: string) => void {
  return (root) => {
    const keys = readJson(root, KEYS_REL) as Record<string, string[]>;
    mutate(keys);
    writeJson(root, KEYS_REL, keys);
  };
}

export function setTitle(title: string, team = "widgets"): (root: string) => void {
  return (root) => {
    const rel = `mattstack/teams/${team}/settings.team.jsonc`;
    writeJson(root, rel, { ...readJson(root, rel), "board.title": title });
  };
}

/** Every answer defaults to "yes", except keyListed, which follows forgeKeys so a key the forge never had reads as unlisted. */
export class FakeLiveChecks implements LiveChecks {
  readonly calls: string[] = [];
  private keyListedAnswers = new Map<string, Tri>();
  private forgeKeyLists = new Map<string, string[] | "unknown">();
  private pushAnswers = new Map<string, Access>();
  private adminAnswers = new Map<string, Access>();
  private tipAnswers = new Map<string, Access>();

  private onForge = new Map<string, string[]>();

  addForgeKey(username: string, publicKey: string): void {
    this.onForge.set(username, [...(this.onForge.get(username) ?? []), publicKey]);
  }

  setKeyListed(username: string, answer: Tri, publicKey?: string): void {
    this.keyListedAnswers.set(`${username}\n${publicKey ?? "*"}`, answer);
  }
  setForgeKeys(username: string, keys: string[] | "unknown"): void {
    this.forgeKeyLists.set(username, keys);
  }
  setPushAccess(username: string, answer: Access): void {
    this.pushAnswers.set(username, answer);
  }
  setRepoAdmin(username: string, answer: Access): void {
    this.adminAnswers.set(username, answer);
  }
  setWasTip(commit: string, answer: Access): void {
    this.tipAnswers.set(commit, answer);
  }

  async keyListed(username: string, publicKey: string): Promise<Tri> {
    this.calls.push(`keyListed ${username}`);
    const set = this.keyListedAnswers.get(`${username}\n${publicKey}`) ?? this.keyListedAnswers.get(`${username}\n*`);
    if (set !== undefined) return set;
    const listed = this.forgeList(username);
    return listed === "unknown" ? "unknown" : listed.includes(publicKey) ? "yes" : "no";
  }
  async forgeKeys(username: string): Promise<string[] | "unknown"> {
    this.calls.push(`forgeKeys ${username}`);
    return this.forgeList(username);
  }
  private forgeList(username: string): string[] | "unknown" {
    return this.forgeKeyLists.get(username) ?? this.onForge.get(username) ?? [];
  }
  async pushAccess(username: string): Promise<Access> {
    this.calls.push(`pushAccess ${username}`);
    return this.pushAnswers.get(username) ?? "yes";
  }
  async repoAdmin(username: string): Promise<Access> {
    this.calls.push(`repoAdmin ${username}`);
    return this.adminAnswers.get(username) ?? "yes";
  }
  async wasTip(commit: string, since: string): Promise<Access> {
    this.calls.push(`wasTip ${commit} ${since}`);
    return this.tipAnswers.get(commit) ?? "yes";
  }
}

/**
 * An org repo after its conversion: owner1 owns the org, dev1 is an admin, dev2 owns widgets, dev3 is a member;
 * keys.json lists dev1, dev2 and owner1, and every scope is signed at seq 1 by owner1 in `conversion`.
 * `git` reads objects; `git_` runs a git command in the clone and returns its stdout.
 */
export async function chainWorld() {
  const base = orgWorld("dev1", { roles: { owners: ["owner1"], admins: ["dev1"], teams: { widgets: { owners: ["dev2"] } } } });
  const { git: git_, ...fields } = base;
  const keyDir = join(base.home, "signing-keys");
  mkdirSync(keyDir, { recursive: true });
  const signers = {} as BaseSigners & Record<string, Signer>;
  const live = new FakeLiveChecks();
  let keyCount = 0;
  const freshSigner = async (username: string, onForge: boolean): Promise<Signer> => {
    const s = await fileSigner(username, await makeKey(keyDir, `${username}-${++keyCount}`));
    if (onForge) live.addForgeKey(username, s.publicKey);
    return s;
  };
  for (const name of ["dev1", "dev2", "dev3", "owner1"]) signers[name] = await freshSigner(name, true);
  const identity: OrgIdentity = { host: "github.com", path: "acme/org" };
  const branch = "main";
  const git: Git = gitAt(base.root);
  const head = () => git_("rev-parse", "HEAD").trim();

  const manifestAt = async (scope: ScopeId, commit: string): Promise<Manifest | null> => {
    const r = await git.run(["cat-file", "blob", `${commit}:${manifestPath(scope)}`]);
    return r.code === 0 ? parseManifest(r.stdout) : null;
  };

  /** A team's first link names `generation`, else an org link signed earlier in the same commit, else the org link HEAD's history says added the team. */
  const signAndCommit = async (links: { scope: ScopeId; signer: Signer; prev: Manifest | null; generation?: string }[], message: string) => {
    git_("add", "-A");
    const tree = git_("write-tree").trim();
    const snaps = await scopesAt(git, tree);
    const out: Manifest[] = [];
    const firstLinkGeneration = async (l: { scope: ScopeId; generation?: string }): Promise<string | undefined> => {
      if (l.generation !== undefined) return l.generation;
      const sameCommitOrg = out.find((m) => m.body.scope === "org");
      if (sameCommitOrg !== undefined) return manifestHash(sameCommitOrg);
      return (await teamGeneration(git, head(), l.scope.slice("team:".length))) ?? undefined;
    };
    for (const l of links) {
      const generation = l.scope === "org" || l.prev !== null ? undefined : await firstLinkGeneration(l);
      const m = await signScope({ org: identity, branch, scope: l.scope, prev: l.prev, entries: snaps.get(l.scope)?.entries ?? [], signer: l.signer, generation });
      writeFileSync(join(base.root, manifestPath(l.scope)), serializeManifest(m));
      out.push(m);
    }
    git_("add", "-A");
    git_("commit", "-q", "-m", message);
    return { commit: head(), manifests: out };
  };

  keysEdit((k) => {
    for (const name of ["dev1", "dev2", "owner1"]) k[name] = [signers[name]!.publicKey];
  })(base.root);
  writeJson(base.root, MARKER, { ...readJson(base.root, MARKER), layout: SIGNED_LAYOUT });
  const conversion = (await signAndCommit([{ scope: "org", signer: signers.owner1, prev: null }, { scope: "team:widgets", signer: signers.owner1, prev: null }], "convert")).commit;

  async function changeMany(o: { edit: (root: string) => void; links: { scope: ScopeId; signer: string | Signer; prev?: Manifest | "current" | null; generation?: string }[] }): Promise<{ commit: string; manifests: Manifest[] }> {
    o.edit(base.root);
    const links = [];
    for (const l of o.links) {
      const signer = typeof l.signer === "string" ? signers[l.signer] : l.signer;
      if (signer === undefined) throw new Error(`no signer named ${String(l.signer)}`);
      links.push({ scope: l.scope, signer, prev: l.prev === undefined || l.prev === "current" ? await manifestAt(l.scope, "HEAD") : l.prev, generation: l.generation });
    }
    return signAndCommit(links, `change ${o.links.map((l) => l.scope).join(" ")}`);
  }

  const w = {
    ...fields,
    git_,
    git,
    identity,
    branch,
    signers,
    live,
    conversion,
    async addSigner(name: string): Promise<Signer> {
      if (signers[name] !== undefined) throw new Error(`a signer named ${name} already exists`);
      signers[name] = await freshSigner(name, true);
      return signers[name]!;
    },
    /** Another key under `username`, not registered as its signer; listed on the forge only with onForge. */
    async newKey(username: string, o: { onForge?: boolean } = {}): Promise<Signer> {
      return freshSigner(username, o.onForge ?? false);
    },
    async manifest(scope: ScopeId, commit = "HEAD"): Promise<Manifest> {
      const m = await manifestAt(scope, commit);
      if (m === null) throw new Error(`no readable ${scope} manifest at ${commit}`);
      return m;
    },
    changeMany,
    async change(o: { scope: ScopeId; edit: (root: string) => void; signer: string | Signer; prev?: Manifest | "current" | null; generation?: string }): Promise<{ commit: string; manifest: Manifest }> {
      const { commit, manifests } = await changeMany({ edit: o.edit, links: [{ scope: o.scope, signer: o.signer, prev: o.prev, generation: o.generation }] });
      return { commit, manifest: manifests[0]! };
    },
    async tamper(edit: (root: string) => void): Promise<string> {
      edit(base.root);
      git_("add", "-A");
      git_("commit", "-q", "--allow-empty", "-m", "tamper");
      return head();
    },
    /** A merge commit of `first` and `second` in that parent order, with git's merged tree (or `tree`); the branch moves to it. */
    async mergeOnTop(o: { first: string; second: string; tree?: string }): Promise<string> {
      const tree = o.tree ?? git_("merge-tree", "--write-tree", o.first, o.second).trim().split("\n")[0]!;
      const merge = git_("commit-tree", tree, "-p", o.first, "-p", o.second, "-m", "merge").trim();
      git_("reset", "-q", "--hard", merge);
      return merge;
    },
    /** A new linear history: one commit per listed commit, with its tree, on `onto` (default the first one's first parent). Returns the new shas; the branch moves to the last. */
    async rewrite(commits: string[], o: { onto?: string } = {}): Promise<string[]> {
      let parent = o.onto ?? git_("rev-list", "--parents", "-1", commits[0]!).trim().split(" ")[1];
      const out: string[] = [];
      commits.forEach((c, i) => {
        const tree = git_("rev-parse", `${c}^{tree}`).trim();
        const sha = git_("commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", `rewrite ${i}`).trim();
        out.push(sha);
        parent = sha;
      });
      git_("reset", "-q", "--hard", out[out.length - 1]!);
      return out;
    },
  };
  return w;
}

export type ChainWorld = Awaited<ReturnType<typeof chainWorld>>;
