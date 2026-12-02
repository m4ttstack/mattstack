/**
 * The team-scope sops secrets store: `~/.mattstack/orgs/<slug>/mattstack/org/secrets/<domain>.json`,
 * encrypted to every team member's age public key via
 * `~/.mattstack/orgs/<slug>/.sops.yaml` (path_regex `mattstack/org/secrets/.*`).
 * This is the N-recipient counterpart to `store.ts`'s single-recipient
 * personal store — every encrypt/decrypt still routes through that module's
 * `SecretsLocation` machinery (`decryptAtLocation`/`writeAtLocation`), just
 * pointed at the team clone's own file and cwd instead of `user/`.
 *
 * A team WRITE still needs THIS machine's own age private key: sops
 * decrypts an existing multi-recipient file with whichever recipient's
 * private key it's handed, and this codebase only ever hands it the one
 * personal identity from `lib/home/age-key.ts` — so writing a team secret
 * for the first time requires that identity to already be one of the
 * `.sops.yaml` recipients (added via `addTeamRecipient`). No age key on this
 * machine yet throws the same `NoAgeKeyError` a personal write would
 * (`sopsAgeKeyEnv`, inside `writeAtLocation`) — callers (commands/setup.ts's
 * `realTeamSecrets`) already know to catch that and fall back to staging.
 * `reencryptTeamSecrets` (`sops updatekeys`) needs that same identity for
 * the same reason and resolves it through the exact same `sopsAgeKeyEnv`
 * helper — never a second, divergent env-resolution path.
 *
 * No per-process memo here (unlike the personal store's `domainMemo`): team
 * membership changes underfoot more than a single personal domain does (a
 * `rt team members sync` re-encrypting every file), and this store is read
 * far less often than it's written, so the simpler always-fresh read isn't
 * worth the staleness-tracking complexity.
 *
 * `.sops.yaml` holds exactly the two creation rules this store writes: the
 * members rule (`mattstack/org/secrets/.*`, every member's key) and the
 * admins rule (`mattstack/org/admin-secrets/.*`, the org owners' and admins'
 * keys). The members rule is always written first, because an older rt
 * reads only the first `age:` line. A rule rt did not write, a third rule,
 * or one rule written twice is refused (`TeamSopsYamlHandEditedError`)
 * rather than silently rewritten.
 *
 * The admin-only file under `mattstack/org/admin-secrets/` uses the same
 * machinery, matched by the admins rule; a Mac whose key the rule does not
 * name reads it as absent (`readAdminSecret`).
 */

import { join } from "path";
import { UserActionableError } from "../errors.ts";
import { createRealAgeKeySeam, renderSopsYamlRules } from "../home/age-key.ts";
import { orgAdminSecretsDir, orgDir, orgSecretsDir } from "../rt-paths.ts";
import { createRealProbes, type Probes } from "../setup/probes.ts";
import { assertMayWrite } from "../team/roles.ts";
import { servedPath } from "../../packages/rt-client/src/settings/trust-serve.ts";
import {
  createRealSecretsExecSeam,
  decryptAtLocation,
  NoAgeKeyError,
  SopsDecryptError,
  sopsAgeKeyEnv,
  sopsKeyMismatch,
  validateDomain,
  validateKey,
  validateSlug,
  writeAtLocation,
  type SecretsExecSeam,
  type SecretsLocation,
  type SecretsSeams,
} from "./store.ts";

/** Thrown by `writeTeamSecret` when the team's `.sops.yaml` names no recipients yet — nothing can be encrypted to nobody. */
export class NoTeamRecipientsError extends Error {
  constructor(slug: string) {
    super(`team "${slug}" has no recipients yet — run \`rt team members sync\``);
  }
}

/** Thrown by `writeTeamRecipients` (and so `addTeamRecipient`/`removeTeamRecipient`) when the team has no local clone yet — never silently `mkdir` a team directory out of a typo'd slug. */
export class NoTeamCloneError extends Error {
  constructor(slug: string) {
    super(`team "${slug}" has no local clone at ${teamCloneRoot(slug)} — clone it first`);
  }
}

/**
 * Thrown by `writeTeamRecipients` when `.sops.yaml` holds a creation rule this store did not write, so rewriting it would lose that rule.
 * Any entry rt cannot read refuses the same way, not only a foreign `path_regex`: a YAML-list `age:` block or an entry that starts with `age` is one too.
 */
export class TeamSopsYamlHandEditedError extends Error {
  constructor(slug: string) {
    super(
      `team "${slug}"'s .sops.yaml has a creation rule rt did not write. rt manages only its ` +
        `"mattstack/org/secrets/.*" and "mattstack/org/admin-secrets/.*" rules; edit recipients by hand instead of through rt.`,
    );
  }
}

/**
 * Thrown by `reencryptTeamSecrets` when `sops updatekeys` fails partway
 * through a team's domain files. `completed`/`remaining` carry which files
 * are already on the new recipient set and which are still on the old one
 * — the message renders both lists so a half-rotated team is loudly
 * described, never just "it failed somewhere".
 */
export class TeamReencryptError extends Error {
  constructor(
    public readonly slug: string,
    public readonly completed: string[],
    public readonly remaining: string[],
    causeMessage: string,
  ) {
    super(
      `team "${slug}": sops updatekeys failed after re-encrypting ${completed.length} of ${completed.length + remaining.length} file(s) — ${causeMessage}\n` +
        `  re-encrypted (on the NEW recipients): ${completed.length ? completed.join(", ") : "(none)"}\n` +
        `  NOT re-encrypted (still on the OLD recipients): ${remaining.length ? remaining.join(", ") : "(none)"}`,
    );
  }
}

/** Exported so `lib/team/create.ts`'s scaffold seeds `.sops.yaml` with the exact same rule this store reads — a divergence here would mean a scaffolded file silently stops matching this store's own creation rule. */
export const TEAM_PATH_REGEX = "mattstack/org/secrets/.*";

export const ADMIN_PATH_REGEX = "mattstack/org/admin-secrets/.*";

/** Which creation rule a call means: every member's, or the org owners' and admins'. */
export type TeamSopsRule = "members" | "admins";

const RULE_REGEX: Record<TeamSopsRule, string> = { members: TEAM_PATH_REGEX, admins: ADMIN_PATH_REGEX };
const RULE_ORDER: readonly TeamSopsRule[] = ["members", "admins"];

export interface SopsRule {
  pathRegex: string;
  recipients: string[];
}

function teamCloneRoot(slug: string): string {
  validateSlug(slug);
  return orgDir(slug);
}

/** `~/.mattstack/orgs/<slug>/mattstack/org/secrets/<domain>.json` */
export function teamSecretsFile(slug: string, domain: string): string {
  validateDomain(domain);
  return join(teamSecretsDir(slug), `${domain}.json`);
}

/** `~/.mattstack/orgs/<slug>/.sops.yaml`; recipients for every `mattstack/org/secrets/*.json` file in this clone. */
export function teamSopsYamlPath(slug: string): string {
  return join(teamCloneRoot(slug), ".sops.yaml");
}

function teamSecretsDir(slug: string): string {
  validateSlug(slug);
  return orgSecretsDir(slug);
}

function adminSecretsDir(slug: string): string {
  validateSlug(slug);
  return orgAdminSecretsDir(slug);
}

const RULE_DIR: Record<TeamSopsRule, (slug: string) => string> = { members: teamSecretsDir, admins: adminSecretsDir };

function teamLocation(slug: string, domain: string): SecretsLocation {
  return {
    filePath: teamSecretsFile(slug, domain),
    filenameOverride: join("mattstack", "org", "secrets", `${domain}.json`),
    cwd: teamCloneRoot(slug),
  };
}

/**
 * A read decrypts the served copy of the file: the clone's in an unsigned org, the accepted state's in a signed one.
 * Null when the org scope is held, which reads as no secrets. Writes keep `teamLocation`.
 */
async function decryptServed(slug: string, location: SecretsLocation, seams: SecretsSeams): Promise<Record<string, string> | null> {
  const filePath = servedPath(slug, "org", location.filenameOverride);
  return filePath === null ? null : decryptAtLocation({ ...location, filePath }, seams);
}

/**
 * Pure builder for the team seam's Bun.spawn opts — the `buildSecretsSpawnOptions`-style
 * unit-testable pin, mirroring `store.ts`'s own (personal-store) builder but
 * fixed to this team's clone root instead of `<mattstackHome>/user`.
 */
export function buildTeamSpawnOptions(
  slug: string,
  opts?: { env?: Record<string, string> },
): { cwd: string; env: Record<string, string | undefined>; stdout: "pipe"; stderr: "pipe" } {
  return { cwd: teamCloneRoot(slug), env: { ...process.env, ...opts?.env }, stdout: "pipe", stderr: "pipe" };
}

/** Real seams for one team: the same personal age identity, a `SecretsExecSeam` whose sops spawns are pinned to this team's clone root. */
export function createRealTeamSecretsSeams(slug: string): SecretsSeams {
  const execSeam: SecretsExecSeam = createRealSecretsExecSeam(teamCloneRoot(slug));
  return { ageKeySeam: createRealAgeKeySeam(), execSeam };
}

/**
 * Parses a `.sops.yaml`'s `age:` recipient value — a single line
 * (`age: key1,key2`, what `writeTeamRecipients` always renders) or a
 * wrapped/indented block (a hand-edited file) — up to the next top-level
 * `- ` rule or end of file. Comma- and newline-separated entries both split
 * out; blank entries (a trailing comma, a blank line) are dropped.
 */
function parseAgeRecipients(content: string): string[] {
  const match = content.match(/age:\s*([\s\S]*?)(?=\n\s*-\s|\n*$)/);
  if (!match) return [];
  return match[1]!
    .replace(/>-/, "")
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Every creation rule in file order, or null when a list entry is not a `path_regex:` rule this store can read. */
export function parseSopsRules(content: string): SopsRule[] | null {
  const entries = [...content.matchAll(/^[ \t]*-[ \t]+\S/gm)].length;
  const starts = [...content.matchAll(/^[ \t]*-[ \t]*path_regex:[ \t]*(\S+)[ \t]*$/gm)];
  if (entries !== starts.length) return null;
  return starts.map((m, i) => {
    const end = i + 1 < starts.length ? starts[i + 1]!.index! : content.length;
    return { pathRegex: m[1]!, recipients: parseAgeRecipients(content.slice(m.index! + m[0].length, end)) };
  });
}

function ruleOf(pathRegex: string): TeamSopsRule | null {
  return RULE_ORDER.find((rule) => RULE_REGEX[rule] === pathRegex) ?? null;
}

/** The rules an existing `.sops.yaml` holds, refusing one this store did not write. */
function ownedRules(slug: string, seams: SecretsSeams): Partial<Record<TeamSopsRule, string[]>> {
  const path = teamSopsYamlPath(slug);
  if (!seams.execSeam.fileExists(path)) return {};
  const rules = parseSopsRules(seams.execSeam.readFile(path));
  if (rules === null) throw new TeamSopsYamlHandEditedError(slug);
  const owned: Partial<Record<TeamSopsRule, string[]>> = {};
  for (const r of rules) {
    const rule = ruleOf(r.pathRegex);
    if (rule === null || owned[rule] !== undefined) throw new TeamSopsYamlHandEditedError(slug);
    owned[rule] = r.recipients;
  }
  return owned;
}

/** The rule's current `age:` recipients; [] when `.sops.yaml` or the rule does not exist yet. A file with no rule this store wrote reads its first rule as the members rule, as it always has. */
export function readTeamRecipients(slug: string, seams: SecretsSeams, rule: TeamSopsRule = "members"): string[] {
  const path = teamSopsYamlPath(slug);
  if (!seams.execSeam.fileExists(path)) return [];
  const content = seams.execSeam.readFile(path);
  const rules = parseSopsRules(content) ?? [];
  if (rules.some((r) => ruleOf(r.pathRegex) !== null)) return rules.find((r) => r.pathRegex === RULE_REGEX[rule])?.recipients ?? [];
  return rule === "members" ? parseAgeRecipients(content) : [];
}

/**
 * Renders and writes `.sops.yaml` with exactly `recipients` (sorted,
 * deduped) as the named rule's recipients, keeping the other rule. Refuses to
 * run against a team with no local clone (`NoTeamCloneError`): the real
 * seam's `writeFile` would otherwise happily `mkdir -p` a fresh `orgs/<slug>/`
 * directory out of a typo'd slug, and refuses a `.sops.yaml` that carries a
 * rule this store did not write (`TeamSopsYamlHandEditedError`) rather than
 * silently dropping it. An empty admins rule is dropped from the file.
 */
export function writeTeamRecipients(slug: string, recipients: string[], seams: SecretsSeams, rule: TeamSopsRule = "members"): void {
  const root = teamCloneRoot(slug);
  if (!seams.execSeam.fileExists(root)) throw new NoTeamCloneError(slug);

  const owned = ownedRules(slug, seams);
  owned[rule] = [...new Set(recipients)].sort();
  const rules = RULE_ORDER.filter((r) => owned[r] !== undefined && (r === "members" || owned[r]!.length > 0)).map((r) => ({
    pathRegex: RULE_REGEX[r],
    recipients: owned[r]!,
  }));
  seams.execSeam.writeFile(teamSopsYamlPath(slug), renderSopsYamlRules(rules));
}

/** The failure a person hits on a Mac whose age key is not yet one of the team's recipients. The sops output goes to the log through `log`. */
export function teamSecretsUnreadable(slug: string, cause: SopsDecryptError): UserActionableError {
  return new UserActionableError("team-secrets-unreadable", `This Mac cannot read the ${slug} team's secrets yet`, { team: slug }, {
    why: sopsKeyMismatch(cause.stderr)
      ? "No age key on this Mac matches the team's recipients. The team owner adds your key, then you pull the team again."
      : "The team's secrets file could not be decrypted on this Mac.",
    next: "rt team pull",
    log: cause.message,
  });
}

async function readableBy<T>(slug: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    if (err instanceof SopsDecryptError) throw teamSecretsUnreadable(slug, err);
    throw err;
  }
}

export async function readTeamSecret(slug: string, domain: string, key: string, seams: SecretsSeams): Promise<string | null> {
  validateKey(key);
  const payload = await readableBy(slug, () => decryptServed(slug, teamLocation(slug, domain), seams));
  return payload === null ? null : payload[key] ?? null;
}

/** Names only for one team domain — mirrors `store.ts`'s `listSecretNames`, never call this to expose values. */
export async function listTeamSecretNames(slug: string, domain: string, seams: SecretsSeams): Promise<string[]> {
  const payload = await readableBy(slug, () => decryptServed(slug, teamLocation(slug, domain), seams));
  return payload === null ? [] : Object.keys(payload);
}

export async function writeTeamSecret(
  slug: string,
  domain: string,
  key: string,
  value: string,
  seams: SecretsSeams,
  // Defaulted rather than folded into SecretsSeams: every real caller wants
  // the real machine's own record, and only a test needs to see a different
  // one.
  probes: Pick<Probes, "readFile" | "home"> = createRealProbes(),
): Promise<void> {
  assertMayWrite(probes, slug, ".sops.yaml");
  validateKey(key);
  const recipients = readTeamRecipients(slug, seams);
  if (recipients.length === 0) throw new NoTeamRecipientsError(slug);

  const location = teamLocation(slug, domain); // also validates domain
  await readableBy(slug, () => writeAtLocation(location, `team-${slug}-${domain}`, key, value, seams));
}

/** Thrown by `writeAdminSecret` when `.sops.yaml` has no admins rule yet: nothing can be encrypted to nobody. */
export class NoAdminRecipientsError extends Error {
  constructor(slug: string) {
    super(`org "${slug}" has no admin-only recipients yet; run rt team admin-secrets`);
  }
}

/** `~/.mattstack/orgs/<slug>/mattstack/org/admin-secrets/<domain>.json`, encrypted only to the org owners' and admins' keys. */
export function adminSecretsFile(slug: string, domain: string): string {
  validateDomain(domain);
  return join(adminSecretsDir(slug), `${domain}.json`);
}

function adminLocation(slug: string, domain: string): SecretsLocation {
  return {
    filePath: adminSecretsFile(slug, domain),
    filenameOverride: join("mattstack", "org", "admin-secrets", `${domain}.json`),
    cwd: teamCloneRoot(slug),
  };
}

export function adminSecretsUnreadable(slug: string, cause: SopsDecryptError): UserActionableError {
  return new UserActionableError("admin-secrets-unreadable", `This Mac cannot open the ${slug} org's admin-only secrets`, { team: slug }, {
    why: "They are locked only to the age keys the roster holds for the org's owners and admins, and this Mac's key is not one of them. Open them from the Mac whose key the roster holds for you.",
    log: cause.message,
  });
}

/** Null when the file or key is absent, or when this Mac cannot open the file: every Mac that is not an org owner's or admin's reads it that way. */
export async function readAdminSecret(slug: string, domain: string, key: string, seams: SecretsSeams): Promise<string | null> {
  validateKey(key);
  try {
    const payload = await decryptServed(slug, adminLocation(slug, domain), seams);
    return payload === null ? null : payload[key] ?? null;
  } catch (err) {
    if (err instanceof NoAgeKeyError) return null;
    if (err instanceof SopsDecryptError && sopsKeyMismatch(err.stderr)) return null;
    throw err;
  }
}

export async function writeAdminSecret(
  slug: string,
  domain: string,
  key: string,
  value: string,
  seams: SecretsSeams,
  probes: Pick<Probes, "readFile" | "home"> = createRealProbes(),
): Promise<void> {
  assertMayWrite(probes, slug, ".sops.yaml");
  validateKey(key);
  if (readTeamRecipients(slug, seams, "admins").length === 0) throw new NoAdminRecipientsError(slug);
  try {
    await writeAtLocation(adminLocation(slug, domain), `admin-${slug}-${domain}`, key, value, seams);
  } catch (err) {
    if (err instanceof SopsDecryptError) throw adminSecretsUnreadable(slug, err);
    throw err;
  }
}

/** The rule's encrypted domain files, sorted. */
export function listRuleFiles(slug: string, seams: SecretsSeams, rule: TeamSopsRule): string[] {
  const dir = RULE_DIR[rule](slug);
  const names = seams.execSeam.listDir ? seams.execSeam.listDir(dir) : [];
  return names
    .filter((name) => name.endsWith(".json"))
    .map((name) => join(dir, name))
    .sort();
}

/**
 * `sops updatekeys -y` per existing domain file — the mechanic behind both
 * member add/remove (called after `writeTeamRecipients`) and `rt secrets
 * rotate --team <slug>` with no domain/key (re-encrypt everything to the
 * current recipient set). A member REMOVED from `.sops.yaml` keeps whatever
 * plaintext they already decrypted before removal — this only stops them
 * from decrypting the file going forward, it can't retroactively revoke
 * what they already read. Callers should say so in their own output.
 *
 * `SOPS_AGE_KEY` is resolved via the same `sopsAgeKeyEnv` helper every
 * decrypt in `store.ts` uses — `updatekeys` decrypts each file's existing
 * data key exactly like a `sops -d` does, and rt never writes an age
 * `keys.txt`, so a call with no env at all fails on a real machine (sops
 * exits 128, "failed to load age identities").
 *
 * `assertMayWrite` runs here rather than in each caller: every path that
 * reaches this function (member add/remove, `rt secrets rotate --team`)
 * mutates every tracked domain file on disk, so only an org admin re-encrypts.
 *
 * `rule` picks which rule's files are walked; sops re-encrypts each file to the
 * recipients of the rule its path matches, so each rule keeps its own recipients.
 */
export async function reencryptTeamSecrets(
  slug: string,
  seams: SecretsSeams,
  probes: Pick<Probes, "readFile" | "home"> = createRealProbes(),
  rule: TeamSopsRule = "members",
): Promise<string[]> {
  assertMayWrite(probes, slug, ".sops.yaml");
  const files = listRuleFiles(slug, seams, rule);
  if (files.length === 0) return [];

  const env = await sopsAgeKeyEnv(seams.ageKeySeam);
  const completed: string[] = [];
  for (const file of files) {
    const result = await seams.execSeam.run(["sops", "updatekeys", "-y", file], { env, sensitive: true });
    if (result.code !== 0) {
      throw new TeamReencryptError(slug, completed, files.slice(completed.length), `sops updatekeys -y ${file}: ${result.stderr}`);
    }
    completed.push(file);
  }
  return completed;
}

export async function addTeamRecipient(slug: string, publicKey: string, seams: SecretsSeams): Promise<{ added: boolean; reencrypted: string[] }> {
  const current = readTeamRecipients(slug, seams);
  if (current.includes(publicKey)) return { added: false, reencrypted: [] };

  writeTeamRecipients(slug, [...current, publicKey], seams);
  try {
    const reencrypted = await reencryptTeamSecrets(slug, seams);
    return { added: true, reencrypted };
  } catch (err) {
    // sops requires the recipients on disk to match what every file is
    // actually encrypted to — a half-applied .sops.yaml (new recipient
    // named, no file re-encrypted to them yet) is a worse state than the
    // one before this call, so roll it back rather than leave it standing.
    writeTeamRecipients(slug, current, seams);
    throw new Error(
      `rt secrets: added ${publicKey} to team "${slug}" but re-encryption failed, so .sops.yaml was rolled back to its ` +
        `previous ${current.length} recipient(s) — ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function removeTeamRecipient(slug: string, publicKey: string, seams: SecretsSeams): Promise<{ removed: boolean; reencrypted: string[] }> {
  const current = readTeamRecipients(slug, seams);
  if (!current.includes(publicKey)) return { removed: false, reencrypted: [] };

  writeTeamRecipients(slug, current.filter((k) => k !== publicKey), seams);
  try {
    const reencrypted = await reencryptTeamSecrets(slug, seams);
    return { removed: true, reencrypted };
  } catch (err) {
    // Security-relevant rollback: until re-encryption actually succeeds,
    // `publicKey` can still decrypt every domain file (its wrapped data key
    // is still IN each file) regardless of what .sops.yaml says — so a
    // rolled-back .sops.yaml here is telling the truth, not hiding it.
    writeTeamRecipients(slug, current, seams);
    throw new Error(
      `rt secrets: removed ${publicKey} from team "${slug}" but re-encryption failed, so .sops.yaml was rolled back — ` +
        `${publicKey} is STILL a recipient and can still decrypt every domain file until rotation succeeds — ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
