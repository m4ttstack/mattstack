/**
 * Property tests for the chain rules. Random histories are built on one signed org and walked by the real `walk`:
 * a valid history is always accepted to its newest link, and no fork, rewrite, replay, truncation, reorder, duplicate,
 * stale signer or junk entry ever makes a Mac keep a link nobody with authority signed, go back to an older link, or
 * report a unit accepted while the tip holds something else.
 *
 * The repo has no fast-check, so the generator is seeded: a failure prints its seed, and PROPERTY_SEED=<n> repeats it.
 * PROPERTY_RUNS scales how many histories each property tries.
 */

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cleanupOrgWorlds } from "../../__tests__/org-world.ts";
import { manifestHash, manifestPath, parseManifest, sameFiles, serializeManifest, signedBytes } from "../manifest.ts";
import { scopesAt, type ScopeSnapshot } from "../scopes.ts";
import { checkShape } from "../sign-scope.ts";
import { SignatureCheckUnavailable, verifySig, type Signer } from "../sshsig.ts";
import type { FileEntry, Manifest, ScopeId, TrustState } from "../types.ts";
import type { WalkResult } from "../walk.ts";
import { commitTree, commitWith, manifestAtCommit, plumb, seeded, signedCommit, TEAM_STORE, titleText, walkFrom } from "./attack-kit.ts";
import { chainWorld, type ChainWorld } from "./chain-world.ts";
import { conversionState } from "./records.ts";

setDefaultTimeout(900_000);
afterEach(() => cleanupOrgWorlds());

const RUNS = Math.max(1, Number(process.env.PROPERTY_RUNS ?? 1));
const SEED = Number(process.env.PROPERTY_SEED ?? 20261203);
const SCOPES: ScopeId[] = ["org", "team:widgets"];
const NOTE = "mattstack/org/note.txt";

type Rnd = ReturnType<typeof seeded>;
/** A link someone with authority over its unit signed, for this org and branch, chained on a link of the same kind. */
type Made = { commit: string; scope: ScopeId; hash: string; manifest: Manifest; signer: string };
type History = { commits: string[]; tip: string; links: Made[] };
type Lab = { w: ChainWorld; authorized: Map<string, Made>; root: Record<ScopeId, Made>; mallory: Signer; spoof: Signer; count: number };

async function lab(): Promise<Lab> {
  const w = await chainWorld();
  // A team owner, and an account with no role, are not repo admins here: neither can sign a reclaim.
  w.live.setRepoAdmin("dev2", "no");
  w.live.setRepoAdmin("mallory", "no");
  const authorized = new Map<string, Made>();
  const root = {} as Record<ScopeId, Made>;
  for (const scope of SCOPES) {
    const manifest = await w.manifest(scope, w.conversion);
    root[scope] = { commit: w.conversion, scope, hash: manifestHash(manifest), manifest, signer: "owner1" };
    authorized.set(root[scope].hash, root[scope]);
  }
  return { w, authorized, root, mallory: await w.addSigner("mallory"), spoof: await w.newKey("dev1"), count: 0 };
}

const SIGNERS: Record<ScopeId, string[]> = { org: ["dev1", "owner1"], "team:widgets": ["dev2", "dev1", "owner1"] };

/** A change to one unit's own content; every call writes bytes no earlier call wrote. */
function contentEdit(l: Lab, scope: ScopeId, parent: string): Record<string, string> {
  const n = ++l.count;
  return scope === "org" ? { [NOTE]: `note ${n}\n` } : { [TEAM_STORE]: titleText(l.w, parent, `title ${n}`) };
}

function record(l: Lab, scope: ScopeId, commit: string, manifest: Manifest, signer: string): Made {
  const made = { commit, scope, hash: manifestHash(manifest), manifest, signer };
  l.authorized.set(made.hash, made);
  return made;
}

/** One valid change to `scope` on `parent`, by someone with authority over it, chained on `prev` (default: what `parent` holds). */
async function validLink(l: Lab, rnd: Rnd, scope: ScopeId, parent: string, prev?: Manifest): Promise<Made> {
  const signer = rnd.pick(SIGNERS[scope]!);
  const made = await signedCommit(l.w, parent, { edits: contentEdit(l, scope, parent), links: [{ scope, signer: l.w.signers[signer]!, ...(prev === undefined ? {} : { prev }) }] });
  return record(l, scope, made.commit, made.manifests[0]!, signer);
}

/** A valid history of `length` commits on the conversion: changes to either unit by people with authority, and commits that change nothing. */
async function validHistory(l: Lab, rnd: Rnd, length: number): Promise<History> {
  const h: History = { commits: [], tip: l.w.conversion, links: [] };
  for (let i = 0; i < length; i++) {
    if (rnd.next() < 0.15) {
      h.tip = commitTree(l.w, plumb(l.w, ["rev-parse", `${h.tip}^{tree}`]), [h.tip], "nothing changed");
    } else {
      const link = await validLink(l, rnd, rnd.next() < 0.5 ? "org" : "team:widgets", h.tip);
      h.links.push(link);
      h.tip = link.commit;
    }
    h.commits.push(h.tip);
  }
  return h;
}

const last = (l: Lab, h: History, scope: ScopeId): Made => h.links.filter((m) => m.scope === scope).at(-1) ?? l.root[scope]!;
const kindOf = (r: WalkResult, scope: ScopeId): string => r.outcomes[scope]?.kind ?? "none";

/**
 * What must hold after every walk, whatever the history: each unit's kept link chains, link by link, through links
 * people with authority signed, down to the conversion; it is never older than the link the Mac came in with; and a
 * unit reads accepted only when the tip holds exactly that link and the files it lists, signed by someone who still
 * has access when the link is new to this Mac.
 */
async function assertSafe(l: Lab, tip: string, r: WalkResult, prior: TrustState, what: string): Promise<void> {
  for (const scope of SCOPES) {
    const kept = r.state.scopes[scope];
    if (kept === undefined) throw new Error(`${what}: ${scope} lost its accepted link`);
    let hash: string | null = kept.manifestHash;
    for (let steps = 0; hash !== null; steps++) {
      const link: Made | undefined = l.authorized.get(hash);
      if (link === undefined || link.scope !== scope || steps > 10_000) throw new Error(`${what}: ${scope} kept a link nobody with authority signed (${hash.slice(0, 12)})`);
      hash = link.manifest.body.prev;
    }
    if (kept.seq < prior.scopes[scope]!.seq) throw new Error(`${what}: ${scope} went back from seq ${prior.scopes[scope]!.seq} to ${kept.seq}`);
    const outcome = r.outcomes[scope];
    if (outcome?.kind !== "accepted") continue;
    const atTip = await manifestAtCommit(l.w, scope, tip);
    const snap = (await scopesAt(l.w.git, tip)).get(scope);
    const tipHoldsIt = atTip !== null && manifestHash(atTip) === kept.manifestHash && outcome.link.manifestHash === kept.manifestHash && snap !== undefined && snap.violations.length === 0 && sameFiles(atTip.body.files, snap.entries);
    if (!tipHoldsIt) throw new Error(`${what}: ${scope} reads accepted, but the tip does not hold its accepted link and files`);
    const isNew = kept.manifestHash !== prior.scopes[scope]!.manifestHash;
    if (isNew && (await l.w.live.pushAccess(l.authorized.get(kept.manifestHash)!.signer)) !== "yes") throw new Error(`${what}: ${scope} newly accepted a link whose signer has no access`);
  }
}

/** Something appended to a valid history by an account that can push; `kinds` is the verdict each named unit must get, `kept` the link it must stay on. */
type Appended = { tip: string; kinds: Partial<Record<ScopeId, string>>; kept?: Partial<Record<ScopeId, string>> };
type Mutation = (l: Lab, h: History, rnd: Rnd) => Promise<Appended>;

function junkManifest(rnd: Rnd, real: Manifest): string {
  const text = serializeManifest(real);
  const at = rnd.int(text.length);
  return rnd.pick([
    () => "",
    () => "not a manifest\n",
    () => "{}",
    () => `${"[".repeat(50_000)}${"]".repeat(50_000)}`,
    () => text.slice(0, at),
    () => `${text.slice(0, at)}${text[at] === "A" ? "B" : "A"}${text.slice(at + 1)}`,
    () => serializeManifest({ body: { ...real.body, seq: real.body.seq + 1, prev: manifestHash(real) }, sig: real.sig }),
    () => serializeManifest({ body: { ...real.body, signer: { ...real.body.signer, username: real.body.signer.username === "owner1" ? "dev1" : "owner1" } }, sig: real.sig }),
    () => JSON.stringify({ ...JSON.parse(text), extra: true }),
  ])();
}

const MUTATIONS: Record<string, Mutation> = {
  /** Files changed with no manifest change. */
  async handEdit(l, h, rnd) {
    const scope = rnd.pick(SCOPES);
    return { tip: commitWith(l.w, h.tip, contentEdit(l, scope, h.tip)), kinds: { [scope]: "tampered" } };
  },
  /** The manifest replaced by junk, a cut or flipped copy, or its own body edited under the old signature. */
  async junk(l, h, rnd) {
    const scope = rnd.pick(SCOPES);
    const withFiles = rnd.next() < 0.5 ? contentEdit(l, scope, h.tip) : {};
    return { tip: commitWith(l.w, h.tip, { ...withFiles, [manifestPath(scope)]: junkManifest(rnd, last(l, h, scope).manifest) }), kinds: { [scope]: "tampered" } };
  },
  /** An older, genuinely signed state of the unit put back at the tip, with or without the files it listed. */
  async replay(l, h, rnd) {
    const scope = rnd.pick(SCOPES);
    const older = [l.root[scope]!, ...h.links.filter((m) => m.scope === scope)].slice(0, -1);
    if (older.length === 0) return MUTATIONS.handEdit!(l, h, rnd);
    const old = rnd.pick(older);
    const tree = rnd.next() < 0.5 ? plumb(l.w, ["rev-parse", `${old.commit}^{tree}`]) : null;
    const tip = tree === null ? commitWith(l.w, h.tip, { [manifestPath(scope)]: serializeManifest(old.manifest) }) : commitTree(l.w, tree, [h.tip], "an old tree again");
    // A whole old tree puts every unit back, so the other unit is unauthorized too unless it had not changed since.
    return { tip, kinds: { [scope]: "tampered" }, kept: { [scope]: last(l, h, scope).hash } };
  },
  /** A well-formed link signed by an account with no role, by a key under an admin's name that the directory never listed, or by a team owner on the org unit. */
  async wrongSigner(l, h, rnd) {
    const scope = rnd.pick(SCOPES);
    const signer = rnd.pick(scope === "org" ? [l.mallory, l.spoof, l.w.signers.dev2!] : [l.mallory, l.spoof, l.w.signers.dev3!]);
    const made = await signedCommit(l.w, h.tip, { edits: contentEdit(l, scope, h.tip), links: [{ scope, signer }] });
    return { tip: made.commit, kinds: { [scope]: "tampered" }, kept: { [scope]: last(l, h, scope).hash } };
  },
  /** A link by someone with authority, but signed for a trial copy or for another org. */
  async wrongContext(l, h, rnd) {
    const scope = rnd.pick(SCOPES);
    const elsewhere = rnd.next() < 0.5 ? { branch: "trial" } : { identity: { host: l.w.identity.host, path: "another/org" } };
    const made = await signedCommit(l.w, h.tip, { edits: contentEdit(l, scope, h.tip), links: [{ scope, signer: l.w.signers.dev1!, ...elsewhere }] });
    return { tip: made.commit, kinds: { [scope]: "tampered" }, kept: { [scope]: last(l, h, scope).hash } };
  },
  /** A second valid link on an older link, published after the first one: the first in the history keeps the unit (G17). */
  async lateFork(l, h, rnd) {
    const scope = rnd.pick(SCOPES);
    const older = [l.root[scope]!, ...h.links.filter((m) => m.scope === scope)].slice(0, -1);
    if (older.length === 0) return MUTATIONS.handEdit!(l, h, rnd);
    const fork = await validLink(l, rnd, scope, h.tip, rnd.pick(older).manifest);
    return { tip: fork.commit, kinds: { [scope]: "tampered" }, kept: { [scope]: last(l, h, scope).hash } };
  },
  /** A link that skips a number, or repeats one, on the newest link. */
  async badCount(l, h, rnd) {
    const scope = rnd.pick(SCOPES);
    const real = last(l, h, scope).manifest;
    const lie = { ...real, body: { ...real.body, seq: real.body.seq + rnd.pick([-1, 1, 5]) } };
    const made = await signedCommit(l.w, h.tip, { edits: contentEdit(l, scope, h.tip), links: [{ scope, signer: l.w.signers.dev1!, prev: lie }] });
    return { tip: made.commit, kinds: { [scope]: "tampered" }, kept: { [scope]: last(l, h, scope).hash } };
  },
};

async function eachSeed(name: string, runs: number, body: (rnd: Rnd, seed: number) => Promise<void>): Promise<void> {
  for (let i = 0; i < runs * RUNS; i++) {
    const seed = SEED + i * 7919 + name.length * 104_729;
    try {
      await body(seeded(seed), seed);
    } catch (err) {
      throw new Error(`${name} failed with PROPERTY_SEED=${seed - i * 7919 - name.length * 104_729} at run ${i}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

describe("chain rules, by random history", () => {
  test("a valid history is always accepted to its newest link, in one walk or in two", async () => {
    const l = await lab();
    await eachSeed("valid", 6, async (rnd) => {
      const h = await validHistory(l, rnd, 2 + rnd.int(5));
      const start = await conversionState(l.w);
      const whole = await walkFrom(l.w, h.tip);
      await assertSafe(l, h.tip, whole, start, "valid history");
      for (const scope of SCOPES) expect([kindOf(whole, scope), whole.state.scopes[scope]?.manifestHash]).toEqual(["accepted", last(l, h, scope).hash]);

      // G16: catching up on several changes at once reaches what catching up on them one stretch at a time does.
      const middle = h.commits[rnd.int(h.commits.length)]!;
      const half = await walkFrom(l.w, middle);
      const rest = await walkFrom(l.w, h.tip, { state: half.state });
      for (const scope of SCOPES) expect([kindOf(rest, scope), rest.state.scopes[scope]]).toEqual([kindOf(whole, scope), whole.state.scopes[scope]]);
    });
  });

  test("nothing an account with push access appends is accepted, on a Mac that was away or one that was caught up", async () => {
    const l = await lab();
    const names = Object.keys(MUTATIONS);
    await eachSeed("appended", names.length * 2, async (rnd, seed) => {
      const name = names[seed % names.length]!;
      const h = await validHistory(l, rnd, 1 + rnd.int(4));
      const caughtUp = (await walkFrom(l.w, h.tip)).state;
      const m = await MUTATIONS[name]!(l, h, rnd);
      for (const [who, prior] of [["a Mac that was away", await conversionState(l.w)], ["a caught-up Mac", caughtUp]] as const) {
        const r = await walkFrom(l.w, m.tip, { state: prior });
        await assertSafe(l, m.tip, r, prior, `${name}, ${who}`);
        for (const [scope, kind] of Object.entries(m.kinds) as [ScopeId, string][]) expect([name, who, scope, kindOf(r, scope)]).toEqual([name, who, scope, kind]);
        for (const [scope, hash] of Object.entries(m.kept ?? {}) as [ScopeId, string][]) expect([name, who, scope, r.state.scopes[scope]?.manifestHash]).toEqual([name, who, scope, hash]);
      }
    });
  });

  test("an authorized successor is always taken past whatever was appended (G41)", async () => {
    const l = await lab();
    const names = Object.keys(MUTATIONS);
    await eachSeed("healed", names.length, async (rnd, seed) => {
      const name = names[seed % names.length]!;
      const h = await validHistory(l, rnd, 1 + rnd.int(3));
      const m = await MUTATIONS[name]!(l, h, rnd);
      const scope = Object.keys(m.kinds)[0] as ScopeId;
      const good = last(l, h, scope);
      // The put-back an owner's Mac signs: the unit's files as the newest valid link listed them, signed as that link's successor.
      const files = Object.fromEntries(plumb(l.w, ["ls-tree", "-r", "--name-only", m.tip]).split("\n").filter((p) => p !== "").map((p) => [p, null as string | null]));
      for (const p of plumb(l.w, ["ls-tree", "-r", "--name-only", good.commit]).split("\n").filter((p) => p !== "")) files[p] = plumb(l.w, ["cat-file", "blob", `${good.commit}:${p}`]) + "\n";
      const other = SCOPES.find((s) => s !== scope)!;
      // Only this unit goes back; the other unit's files and manifest stay as the tip has them.
      const keepOther = (p: string) => (other === "team:widgets" ? p.startsWith("mattstack/teams/widgets/") : !p.startsWith("mattstack/teams/widgets/"));
      for (const p of Object.keys(files)) if (keepOther(p)) delete files[p];
      const healed = await signedCommit(l.w, m.tip, { edits: files, links: [{ scope, signer: l.w.signers.owner1!, prev: good.manifest }] });
      record(l, scope, healed.commit, healed.manifests[0]!, "owner1");
      const r = await walkFrom(l.w, healed.commit);
      await assertSafe(l, healed.commit, r, await conversionState(l.w), `${name}, then a put-back`);
      expect([name, kindOf(r, scope), r.state.scopes[scope]?.seq]).toEqual([name, "accepted", good.manifest.body.seq + 1]);
    });
  });

  test("a history cut short, rewritten or reordered never takes a Mac back or onto a link nobody signed", async () => {
    const l = await lab();
    await eachSeed("rewritten", 8, async (rnd) => {
      const h = await validHistory(l, rnd, 3 + rnd.int(4));
      const caughtUp = (await walkFrom(l.w, h.tip)).state;
      const trees = h.commits.map((c) => plumb(l.w, ["rev-parse", `${c}^{tree}`]));
      const relinear = (order: number[]): string => order.reduce((parent, i) => commitTree(l.w, trees[i]!, [parent], "rewritten"), l.w.conversion);
      const cut = rnd.int(h.commits.length - 1);
      const shuffled = h.commits.map((_, i) => i).sort(() => rnd.next() - 0.5);
      const shapes: [string, string][] = [
        ["truncated", cut === 0 && rnd.next() < 0.5 ? l.w.conversion : h.commits[cut]!],
        ["rewritten without its newest commits", relinear(h.commits.slice(0, cut + 1).map((_, i) => i))],
        ["reordered", relinear(shuffled)],
        ["duplicated", relinear([...shuffled.slice(0, 2), ...h.commits.map((_, i) => i), ...shuffled.slice(0, 2)])],
      ];
      for (const [shape, tip] of shapes) {
        for (const [who, prior] of [["a Mac that was away", await conversionState(l.w)], ["a caught-up Mac", caughtUp]] as const) {
          const r = await walkFrom(l.w, tip, { state: prior });
          await assertSafe(l, tip, r, prior, `${shape}, ${who}`);
          // A caught-up Mac whose newest accepted link is gone from the tip never reads that unit accepted.
          if (who === "a caught-up Mac") for (const scope of SCOPES) if ((await manifestAtCommit(l.w, scope, tip)) === null || manifestHash((await manifestAtCommit(l.w, scope, tip))!) !== prior.scopes[scope]!.manifestHash) expect([shape, scope, kindOf(r, scope)]).not.toEqual([shape, scope, "accepted"]);
        }
      }
      // The same commits again under new ids, in order and complete, are the same history: a caught-up Mac stays accepted (relocation).
      const same = relinear(h.commits.map((_, i) => i));
      const r = await walkFrom(l.w, same, { state: caughtUp });
      await assertSafe(l, same, r, caughtUp, "rewritten in full");
      for (const scope of SCOPES) expect(["rewritten in full", scope, kindOf(r, scope)]).toEqual(["rewritten in full", scope, "accepted"]);
    });
  });

  test("a newest link whose signer lost access is held, never accepted and never called unauthorized (G36)", async () => {
    const l = await lab();
    await eachSeed("stale", 5, async (rnd) => {
      const h = await validHistory(l, rnd, 2 + rnd.int(4));
      const caughtUp = (await walkFrom(l.w, h.tip)).state;
      const gone = rnd.pick(["dev1", "dev2", "owner1"]);
      l.w.live.setPushAccess(gone, "no");
      try {
        const away = await walkFrom(l.w, h.tip);
        await assertSafe(l, h.tip, away, await conversionState(l.w), `stale ${gone}`);
        const stale = (scope: ScopeId): boolean => last(l, h, scope) !== l.root[scope] && last(l, h, scope).signer === gone;
        expect([gone, "org", kindOf(away, "org")]).toEqual([gone, "org", stale("org") ? "stale-signer" : "accepted"]);
        // A team is judged by the org unit, so behind a held org unit its newer links wait; it is never accepted on a signer who is gone.
        const team = kindOf(away, "team:widgets");
        if (stale("team:widgets")) expect([gone, "team", team]).not.toEqual([gone, "team", "accepted"]);
        else expect([gone, "team", stale("org") ? ["accepted", "waiting"].includes(team) : team === "accepted"]).toEqual([gone, "team", true]);
        for (const scope of SCOPES) expect([gone, scope, kindOf(away, scope)]).not.toEqual([gone, scope, "tampered"]);
        // G21: a Mac that accepted the change before its signer left keeps it.
        const still = await walkFrom(l.w, h.tip, { state: caughtUp });
        for (const scope of SCOPES) expect([gone, scope, kindOf(still, scope)]).toEqual([gone, scope, "accepted"]);
      } finally {
        l.w.live.setPushAccess(gone, "yes");
      }
    });
  });
});

describe("a manifest's shape, by random change", () => {
  const sha = (n: number): string => n.toString(16).padStart(64, "0");
  const files = (rnd: Rnd): FileEntry[] => Array.from({ length: 1 + rnd.int(4) }, (_, i) => ({ path: `mattstack/org/f${i}`, mode: rnd.pick(["100644", "100755"] as const), sha256: sha(rnd.int(1e9)) }));

  test("checkShape passes a link that follows its predecessor and refuses any single change to it", async () => {
    const org = { host: "github.com", path: "acme/org" };
    await eachSeed("shape", 400, async (rnd) => {
      const scope: ScopeId = rnd.pick(["org", "team:widgets"]);
      const generation = scope === "org" ? undefined : sha(rnd.int(1e9));
      const signer = { username: "dev1", fingerprint: "SHA256:abc" };
      const previous: Manifest = { body: { v: 1, org, branch: "main", scope, seq: 1 + rnd.int(50), prev: rnd.next() < 0.3 ? null : sha(rnd.int(1e9)), files: files(rnd), signer, ...(generation === undefined ? {} : { generation }) }, sig: "sig" };
      const entries = files(rnd);
      const good: Manifest = { body: { ...previous.body, seq: previous.body.seq + 1, prev: manifestHash(previous), files: entries }, sig: "sig" };
      const snapshot: ScopeSnapshot = { entries, manifestOid: null, violations: [] };
      const check = (manifest: Manifest, snap = snapshot, prev: Manifest | null = previous) => checkShape({ manifest, snapshot: snap, org, branch: "main", scope, previous: prev });
      expect(check(good)).toBeNull();

      const body = good.body;
      const changed: Manifest[] = [
        { ...good, body: { ...body, seq: body.seq + rnd.pick([-2, -1, 1, 2, 100]) } },
        { ...good, body: { ...body, prev: rnd.pick([null, previous.body.prev, sha(rnd.int(1e9))]) === body.prev ? sha(1) : rnd.pick([null, sha(rnd.int(1e9))]) } },
        { ...good, body: { ...body, branch: "trial" } },
        { ...good, body: { ...body, org: { host: "gitlab.com", path: org.path } } },
        { ...good, body: { ...body, org: { host: org.host, path: "acme/other" } } },
        { ...good, body: { ...body, scope: scope === "org" ? "team:widgets" : "org" } },
        { ...good, body: { ...body, files: body.files.slice(1) } },
        { ...good, body: { ...body, files: [...body.files, { path: "mattstack/org/zz", mode: "100644", sha256: sha(7) }] } },
        { ...good, body: { ...body, files: body.files.map((f, i) => (i === 0 ? { ...f, sha256: sha(rnd.int(1e9) + 1e9) } : f)) } },
        { ...good, body: { ...body, files: body.files.map((f, i) => (i === 0 ? { ...f, mode: f.mode === "100644" ? "100755" : "100644" } : f)) } },
        { ...good, body: { ...body, generation: sha(rnd.int(1e9) + 2e9) } },
      ];
      for (const m of changed) expect(check(m)).not.toBeNull();
      // A first link is refused as a successor, a successor as a first link, and any file rt would not sign refuses the link.
      expect(check(good, snapshot, null)).not.toBeNull();
      expect(check(good, { ...snapshot, violations: ["a link"] })).not.toBeNull();
    });
  });

  test("parseManifest never throws on junk, and no re-encoding or edit of a signed manifest makes a different link that verifies", async () => {
    const w = await chainWorld();
    const real = await w.manifest("org");
    const text = serializeManifest(real);
    const key = w.signers.owner1!.publicKey;
    expect(await verifySig(signedBytes(real.body), real.sig, real.body.signer.username, key)).toBe(true);

    await eachSeed("junk", 300, async (rnd) => {
      const junk = rnd.pick([
        () => Array.from({ length: rnd.int(200) }, () => String.fromCharCode(rnd.int(0x2ff))).join(""),
        () => `${"{\"a\":".repeat(rnd.int(5000))}1${"}".repeat(rnd.int(5000))}`,
        () => JSON.stringify({ body: rnd.pick([null, 1, [], "x", { v: rnd.int(3), seq: rnd.pick([-1, 0, 1.5, 1e21, "1"]), __proto__: { v: 1 } }]), sig: rnd.pick([null, 1, "", "-----BEGIN SSH SIGNATURE-----"]) }),
        () => text.slice(0, rnd.int(text.length)),
        () => text + text,
      ])();
      expect(() => parseManifest(junk)).not.toThrow();
    });

    // The same manifest written with its keys in another order or with other spacing is the same link or no link at all.
    const shuffle = (v: unknown, rnd: Rnd): unknown => (Array.isArray(v) ? v.map((x) => shuffle(x, rnd)) : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(() => rnd.next() - 0.5).map(([k, x]) => [k, shuffle(x, rnd)])) : v);
    await eachSeed("re-encoded", 40, async (rnd) => {
      const again = parseManifest(JSON.stringify(shuffle(JSON.parse(text), rnd), null, rnd.int(4)));
      if (again !== null) expect(manifestHash(again)).toBe(manifestHash(real));
    });

    // One character changed anywhere: no link, the same link, or a link whose signature does not verify.
    await eachSeed("edited", 24, async (rnd) => {
      const at = rnd.int(text.length);
      const edited = parseManifest(`${text.slice(0, at)}${text[at] === "1" ? "2" : "1"}${text.slice(at + 1)}`);
      if (edited === null || manifestHash(edited) === manifestHash(real)) return;
      const verifies = await verifySig(signedBytes(edited.body), edited.sig, edited.body.signer.username, key).catch((err: unknown) => {
        if (err instanceof SignatureCheckUnavailable) return false;
        throw err;
      });
      expect([at, verifies]).toEqual([at, false]);
    });
  });
});
