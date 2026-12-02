import { orgIsSigned } from "../../packages/rt-client/src/settings/trust-serve.ts";
/**
 * One pull of an org clone that works whether or not the rt daemon runs. A
 * Mac that is still waiting for its join to be approved has no daemon yet,
 * so the direct path fetches and fast-forwards the clone itself, behind the
 * same layout gate the daemon's pull uses.
 */

import { join } from "path";
import { layoutGate } from "../daemon/home-snapshot.ts";
import type { PullResult } from "../daemon/home-snapshot.ts";
import { orgDirUnder } from "../rt-paths.ts";
import type { Probes } from "../setup/probes.ts";
import { parseOriginUrl } from "../setup/team-settings.ts";
import { gitWithRtCredential } from "./git-credential.ts";
import { ORG_LAYOUT } from "./org-marker.ts";
import { checkedOutBranch } from "./org-branch.ts";
import { holdSentence } from "./org-layout.ts";
import { withoutUrls } from "./redact.ts";
import { storedForgeToken } from "./stored-forge-token.ts";
import type { GateVerdict } from "./org-layout.ts";
import { heldSentence, pullOrg, scopeHeldSentence, type OrgSigning } from "./signing/org-writes.ts";
import type { Outcome, ScopeId } from "./signing/types.ts";

export const PULL_TIMEOUT_MS = 180_000;

/** `held` names each scope the pull moved past without taking its change (changed outside mattstack, signed by someone who lost access, ...). */
export type OrgPull = { outcome: "pulled" | "up-to-date" | "held" | "skipped" | "failed"; detail: string; held?: string[] };

type PullSeams = {
  token?: (p: Probes, remote: string) => Promise<string | null>;
  signing?: OrgSigning;
  /** The layout gate; tests of a signed org skip it while ORG_LAYOUT is below the signed layout. */
  gate?: (p: Probes, dir: string, ref: string, branch: string) => Promise<GateVerdict | null>;
};

interface PullReply {
  ok: boolean;
  data?: PullResult;
  error?: string;
  failure?: { code: string; message: string };
}

const GIT_ENV = { GIT_TERMINAL_PROMPT: "0" };

function firstLine(text: string, fallback: string): string {
  const line = text.split("\n").find((l) => l.trim() !== "");
  return withoutUrls(line?.trim() ?? fallback);
}

function withHeld(r: OrgPull, scopesHeld: { scope: ScopeId; kind: Outcome["kind"] }[] | undefined): OrgPull {
  return scopesHeld === undefined || scopesHeld.length === 0 ? r : { ...r, held: scopesHeld.map((s) => scopeHeldSentence(s.scope, s.kind)) };
}

function fromDaemon(slug: string, res: PullReply): OrgPull {
  if (!res.ok || !res.data) return { outcome: "failed", detail: withoutUrls(res.failure?.message ?? res.error ?? `${slug} was not pulled`) };
  const { outcome, detail, hold, signingHeld, scopesHeld } = res.data;
  if (hold) return { outcome: "held", detail: withoutUrls(detail ?? holdSentence(hold)) };
  if (signingHeld) return withHeld({ outcome: "held", detail: withoutUrls(detail ?? `${slug} was not pulled`) }, scopesHeld);
  if (outcome === "up-to-date") return withHeld({ outcome: "up-to-date", detail: `${slug} is already up to date` }, scopesHeld);
  if (outcome === "conflict" || outcome === "skipped") return { outcome: "skipped", detail: withoutUrls(detail ?? `${slug} was not pulled`) };
  return withHeld({ outcome: "pulled", detail: withoutUrls(detail ?? `Pulled ${slug}`) }, scopesHeld);
}

async function pullDirect(p: Probes, slug: string, seams: PullSeams): Promise<OrgPull> {
  const token = seams.token ?? storedForgeToken;
  const dir = orgDirUnder(p.home, slug);
  const branch = await checkedOutBranch(p, dir);
  if (branch === null) return { outcome: "skipped", detail: `Your copy of ${slug} has no branch checked out, so it was not pulled` };

  const config = p.readFile(join(dir, ".git", "config"));
  const remote = config !== null ? parseOriginUrl(config) : null;
  let secret: string | null = null;
  if (remote !== null) {
    try {
      secret = await token(p, remote);
    } catch {
      secret = null;
    }
  }
  const fetch = gitWithRtCredential(["-C", dir, "fetch", "-q", "origin", branch], Boolean(secret), GIT_ENV, { remote });
  const fetched = await p.exec(fetch.argv, { env: fetch.env, timeoutMs: PULL_TIMEOUT_MS });
  if (fetched.code !== 0) return { outcome: "failed", detail: firstLine(fetched.stderr, `git fetch exited ${fetched.code}`) };

  try {
    const verdict = await (seams.gate ?? ((q, d, ref, b) => layoutGate(q.exec, d, ref, b)))(p, dir, "FETCH_HEAD", branch);
    if (verdict) return { outcome: "held", detail: holdSentence(verdict.kind === "above" ? { layout: verdict.layout, reads: ORG_LAYOUT } : { moved: verdict.dataBranch }) };
  } catch (err) {
    return { outcome: "failed", detail: firstLine(err instanceof Error ? err.message : String(err), "git show failed") };
  }

  const heads = await p.exec(["git", "-C", dir, "rev-parse", "HEAD", "FETCH_HEAD"]);
  const [head, tip] = heads.stdout.split("\n").map((l) => l.trim());
  // A signed clone goes through the check even with nothing new: it says whether this Mac is anchored and what it holds.
  if (heads.code === 0 && head && head === tip && !orgIsSigned(slug, p.home)) return { outcome: "up-to-date", detail: `${slug} is already up to date` };

  const status = await p.exec(["git", "-C", dir, "status", "--porcelain"]);
  if (status.code !== 0) return { outcome: "failed", detail: firstLine(status.stderr, `git status exited ${status.code}`) };
  if (status.stdout.trim() !== "") return { outcome: "skipped", detail: `Your copy of ${slug} has unsaved changes, so it was not moved` };

  const pulled = await pullOrg(p, slug, {
    dir,
    tipRef: heads.code === 0 && tip ? tip : "FETCH_HEAD",
    fetch: async () => {},
    // An unsigned clone fast-forwards only, as before: one with commits of its own that origin moved past is left to the person.
    unsignedRebase: async () => ({ ok: false, outcome: "refused", detail: `your copy of ${slug} has commits origin does not, and origin moved past them, so it is not possible to fast-forward` }),
    ...(seams.signing === undefined ? {} : { signing: seams.signing }),
  });
  if (pulled.outcome === "held") return withHeld({ outcome: "held", detail: heldSentence("pull", pulled.why ?? `rt could not check ${slug}'s changes`) }, pulled.scopesHeld);
  if (pulled.outcome === "refused" || pulled.outcome === "conflict") return { outcome: "failed", detail: firstLine(pulled.why ?? "", `${slug} was not pulled`) };
  if (pulled.outcome === "up-to-date") return withHeld({ outcome: "up-to-date", detail: `${slug} is already up to date` }, pulled.scopesHeld);
  return withHeld({ outcome: "pulled", detail: `Pulled ${slug}` }, pulled.scopesHeld);
}

/** Never throws: a failure is reported as the `failed` outcome with git's first line. */
export async function pullOrgClone(p: Probes, slug: string, seams: PullSeams = {}): Promise<OrgPull> {
  try {
    if ((await p.daemon("ping")) !== null) {
      const res = (await p.daemon("team:pull", { slug }, PULL_TIMEOUT_MS)) as PullReply | null;
      if (res === null) return { outcome: "skipped", detail: "The pull is still running in the daemon" };
      // No daemon instance owns this clone (sync turned off, or a clone the rescan has not seen), so nothing races a direct pull.
      if (res.ok || res.failure?.code !== "no-team") return fromDaemon(slug, res);
    }
    return await pullDirect(p, slug, seams);
  } catch (err) {
    return { outcome: "failed", detail: firstLine(err instanceof Error ? err.message : String(err), `${slug} was not pulled`) };
  }
}
