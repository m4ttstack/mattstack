#!/usr/bin/env bun
import { UserActionableError, failureFor, logFailureDetail } from "../lib/errors.ts";
import { orgDir } from "../lib/rt-paths.ts";
import { createRealProbes } from "../lib/setup/probes.ts";
import { shellQuote } from "../lib/team/org-branch.ts";
import { ORG_CLONE_FOLDERS } from "../lib/team/org-clone.ts";
import { KEYS_REL, manifestPath, parseManifest } from "../lib/team/signing/manifest.ts";
import { clearConversionIntent, conversionReviewBlocks, pinAcceptedRoot, planSignedConversion, resumeSignedConversion, unpublishedConversion, SignedConversionRefusal, writeSignedConversion, type ConversionPlan, type PinRoot } from "../lib/team/signed-conversion.ts";
import { forgeRefOf } from "../lib/team/signing/forge-call.ts";
import { listSigningKeys } from "../lib/team/signing/forge-keys.ts";
import { createRealSigningKeySeam, keychainSigner } from "../lib/team/signing/keychain-key.ts";
import { gitAt } from "../lib/team/signing/git.ts";
import { ROOT_PIN_NAME, writeRootPin } from "../lib/team/signing/root-pin.ts";
import { forgetSignedOrigin, takeBackSignedState } from "../lib/team/signing/sign-all.ts";
import type { Signer } from "../lib/team/signing/sshsig.ts";
import { storedForgeToken } from "../lib/team/stored-forge-token.ts";
import * as out from "../lib/ui/out.ts";
import { usageFailure } from "../lib/ui/usage.ts";
import { currentOrg } from "../packages/rt-client/src/settings/stores.ts";
import { ConversionRefusal, cloneRoot, preflight } from "./lib/org-conversion.ts";

const USAGE = "bun scripts/move-to-signed-data.ts <clone-dir> --admin <username> [--write] | <clone-dir> --pin-root";

function refuse(title: string, why?: string, next?: string | string[]): never {
  const commands = next === undefined ? [] : Array.isArray(next) ? next : [next];
  out.note(out.line("refused", title), ...(why ? [out.callout("why", why)] : []), ...(commands.length ? [out.callout("next", ...commands.map(out.cmd))] : []));
  process.exit(2);
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function guarded<T>(check: () => T | Promise<T>): Promise<T> {
  try {
    return await check();
  } catch (err) {
    if (err instanceof ConversionRefusal || err instanceof SignedConversionRefusal) refuse(err.message, err.why, err.next);
    throw err;
  }
}

/** Asks at a terminal; there is no --yes, so the review is always read before anything is signed. */
async function confirmAtTerminal(plan: ConversionPlan): Promise<boolean> {
  if (!process.stdin.isTTY) refuse("Run this at a terminal", "It asks before signing, and there is no way to answer without one.");
  out.print(out.line("needs-you", `Sign every scope of the ${plan.org} org as it stands now?`, "Type yes to sign, anything else to stop"));
  for await (const line of console) return line.trim().toLowerCase() === "yes";
  return false;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cloneArg = args.shift();
  if (!cloneArg || cloneArg.startsWith("--")) {
    out.fail(usageFailure("Name the org clone to sign", USAGE));
    process.exit(2);
  }
  let admin: string | undefined;
  let write = false;
  let pinRootOnly = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--write") write = true;
    else if (arg === "--pin-root") pinRootOnly = true;
    else if (arg === "--admin" && args[i + 1] && !args[i + 1]!.startsWith("--") && admin === undefined) admin = args[++i]!;
    else {
      out.fail(usageFailure("Check the arguments", USAGE));
      process.exit(2);
    }
  }
  if (!admin && !pinRootOnly) {
    out.fail(usageFailure("Name the org admin who signs the org's data", USAGE));
    process.exit(2);
  }
  const repo = await guarded(() => cloneRoot(cloneArg));
  const p = createRealProbes();
  const remote = repo.git("config", "--get", "remote.origin.url").trim();
  const token = await storedForgeToken(p, remote);
  const ref = forgeRefOf(remote, token);
  const forgeRef = ref;
  const pinRoot: PinRoot | undefined = forgeRef === null ? undefined : (commit) => writeRootPin(p, forgeRef, commit);
  const pinRetry = `bun scripts/move-to-signed-data.ts ${shellQuote(repo.path)} --pin-root`;
  const pinNote = (refused: string | undefined) =>
    refused === undefined ? [] : [out.callout("note", `rt could not pin the org's first signed commit in the repo's ${ROOT_PIN_NAME} setting (${refused}). A repo admin pins it, so a recovery from a Mac with no trust record can check the history: `, out.cmd(pinRetry))];
  if (pinRootOnly) {
    if (forgeRef === null) refuse("rt cannot reach this org's forge", "The org's origin is not a GitHub or GitLab repo rt holds a token for.");
    const pinned = await guarded(() => pinAcceptedRoot(repo.path, async (commit) => writeRootPin(p, forgeRef, commit)));
    if (pinned.refused !== undefined) refuse(`The forge refused the pin: ${pinned.refused}`, `Only a repo admin can write the repo's ${ROOT_PIN_NAME} setting.`);
    out.print(out.line("done", `Pinned ${pinned.root.slice(0, 12)} as the org's first signed commit`, `In the repo's ${ROOT_PIN_NAME} setting`));
    return;
  }
  const adminName = admin!;
  // A conversion stopped between its commit and its push: --write publishes it or takes it back; a plain run names it.
  const stopped = write ? await unpublishedConversion(repo.path, { rebuild: true }) : null;
  if (stopped !== null) {
    const resumed = await guarded(() => resumeSignedConversion({ ...stopped, dir: repo.path, rtCredential: token !== null, ...(pinRoot === undefined ? {} : { pinRoot }) }));
    if ("published" in resumed) {
      out.print(out.line("done", `Published the conversion of the ${stopped.org} org in ${resumed.published.slice(0, 12)}`, "Existing Macs accept it once they update; turn team sync back on"), ...pinNote(resumed.pinRefused), out.callout("next", out.cmd("rt settings set rt.teamSnapshot '{\"enabled\": true}' --scope machine")));
    } else {
      out.print(out.line("off", "Origin moved since the stopped conversion, so rt took it back", "Run the script again to review and convert what origin holds now"), out.callout("next", out.cmd(`bun scripts/move-to-signed-data.ts ${shellQuote(repo.path)} --admin ${shellQuote(adminName)}`)));
    }
    return;
  }
  const plan = await guarded(() => planSignedConversion({ dir: repo.path, admin: adminName, rtCredential: token !== null, forgeKeys: async (u) => (ref === null ? "unknown" : listSigningKeys(p, ref, u)) }));
  // rt reads, pulls and publishes the clone under ~/.mattstack/orgs, so a conversion made in any other clone would never reach the org.
  if (repo.path !== orgDir(plan.org) || currentOrg() !== plan.org) {
    refuse("Run this on the org clone rt reads", undefined, `bun scripts/move-to-signed-data.ts ~/.mattstack/orgs/${plan.org} --admin ${shellQuote(adminName)}`);
  }
  out.print(...conversionReviewBlocks(plan));
  const rerun = `bun scripts/move-to-signed-data.ts ${shellQuote(repo.path)} --admin ${shellQuote(adminName)}`;
  if (!write) {
    out.print(out.line("off", "Nothing was written", "Review the roles and files above, then run again with --write"), out.callout("next", out.cmd(`${rerun} --write`)));
    return;
  }
  const { start } = await guarded(() => preflight(repo, adminName, { managedFolders: ORG_CLONE_FOLDERS, usage: USAGE }));
  let signer: Signer;
  try {
    signer = await keychainSigner(createRealSigningKeySeam(), adminName);
  } catch (err) {
    refuse("This Mac has no signing key rt can use", errorText(err), "rt team keys register");
  }
  let done: Awaited<ReturnType<typeof writeSignedConversion>>;
  try {
    done = await guarded(() => writeSignedConversion({ plan, signer, confirm: confirmAtTerminal, rtCredential: token !== null, ...(pinRoot === undefined ? {} : { pinRoot }) }));
  } catch (err) {
    const reached = repo.git("rev-parse", "HEAD").trim();
    // Only the files the conversion writes may be reset away; anything else changed meanwhile keeps the clone as it is.
    const changed = repo.git("status", "--porcelain").split("\n").filter((l) => l.trim() !== "").map((l) => l.slice(3));
    const own = (path: string) => path === KEYS_REL || path === "mattstack/mattstack.jsonc" || (path.startsWith("mattstack/") && path.endsWith("/manifest.json"));
    // HEAD must be the start or this run's own conversion: one commit on the start, its org link signed by this admin.
    const read = (...argv: string[]): string | null => {
      try {
        return repo.git(...argv);
      } catch {
        return null;
      }
    };
    const parent = reached === start ? start : read("rev-parse", "--verify", "-q", `${reached}^`)?.trim();
    const orgLink = reached === start ? null : parseManifest(read("show", `${reached}:${manifestPath("org")}`) ?? "");
    const ours = reached === start || (parent === start && orgLink !== null && orgLink.body.signer.username.toLowerCase() === adminName.toLowerCase());
    if (!ours || changed.some((path) => !own(path))) {
      throw new UserActionableError("move-stopped", "The conversion stopped partway, and the clone has other changes made meanwhile, so rt left it as it is", {}, { log: errorText(err), next: `git -C ${shellQuote(repo.path)} status` });
    }
    if (reached !== start) {
      let back = false;
      try {
        // Taken back only while the branch is still this run's commit and the files it wrote are as it wrote them.
        back = await takeBackSignedState(gitAt(repo.path), { branch: plan.branch, commit: reached, to: start });
        // A record or marker written for the commit taken back would read the org as signed.
        if (back) await forgetSignedOrigin(plan.org, plan.branch, reached);
        if (back) clearConversionIntent(plan.org);
      } catch (resetErr) {
        throw new UserActionableError("move-rollback-failed", "The conversion stopped partway, and the clone could not be put back", {}, { log: `conversion: ${errorText(err)}\ntake back: ${errorText(resetErr)}`, next: `git -C ${shellQuote(repo.path)} status` });
      }
      if (!back) throw new UserActionableError("move-stopped", "The conversion stopped partway, and the clone changed meanwhile, so rt left the conversion commit in place", {}, { log: errorText(err), next: `git -C ${shellQuote(repo.path)} status` });
    }
    throw new UserActionableError("move-stopped", "The conversion stopped partway, and the clone is back as it was", {}, { log: errorText(err) });
  }
  if ("declined" in done) {
    out.print(out.line("off", "Nothing was signed"));
    return;
  }
  out.print(
    out.line("done", `Signed every scope of the ${plan.org} org in ${done.commit.slice(0, 12)} and published it`, "Existing Macs accept it once they update; turn team sync back on"),
    ...pinNote(pinRoot === undefined ? "rt has no forge token for this org's host" : done.pinRefused),
    out.callout("next", out.cmd("rt settings set rt.teamSnapshot '{\"enabled\": true}' --scope machine")),
  );
}

try {
  await main();
} catch (err) {
  const failure = err instanceof UserActionableError ? err : new UserActionableError("move-failed", "The conversion could not continue", {}, { log: errorText(err) });
  logFailureDetail(failure);
  out.fail(failureFor(failure));
  process.exit(1);
}
