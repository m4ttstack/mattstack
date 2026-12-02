import { orgIsSigned, trustRecordBranchOf } from "../../../packages/rt-client/src/settings/trust-serve.ts";
import type { ScopeId } from "../../../packages/rt-client/src/settings/signed-org.ts";
import { orgLayoutState } from "../../team/org-layout.ts";
import { loadTrustRecord, type TrustRecord } from "../../team/signing/trust-store.ts";
import type { Outcome } from "../../team/signing/types.ts";
import { readTeamLocal } from "../../team/team-local.ts";
import { row, type Action, type Row } from "../contract.ts";
import type { Probes } from "../probes.ts";

export const ORG_TRUST_ROW_ID = "org.trust";

const RE_ANCHOR = "ask an org admin to re-anchor this Mac";

function scopeName(scope: ScopeId): string {
  return scope === "org" ? "the org" : scope.slice("team:".length);
}

function possessive(name: string): string {
  return name.endsWith("s") ? `${name}'` : `${name}'s`;
}

/** The spec's words for a held scope; null for an accepted one. */
function heldLine(scope: ScopeId, outcome: Outcome | undefined): string | null {
  const name = scopeName(scope);
  switch (outcome?.kind) {
    case "accepted":
      return null;
    case "unverifiable":
    case "waiting":
      return `can't check ${name} right now`;
    case "tampered":
      return `${name} was changed outside mattstack`;
    case "rewound":
      return `waiting for an owner to restore ${name}`;
    case "stale-signer":
      return `${possessive(name)} latest change was signed by someone who no longer has access`;
    default:
      return RE_ANCHOR;
  }
}

/** A scope with no outcome is one this Mac signed itself and serves (its own state counts as accepted) unless it is held. */
function heldLines(record: TrustRecord): string[] {
  const scopes = [...new Set([...Object.keys(record.serve), ...Object.keys(record.outcomes)])].sort() as ScopeId[];
  const lines = scopes.flatMap((scope) => {
    const outcome = record.outcomes[scope];
    const line = outcome !== undefined ? heldLine(scope, outcome) : record.serve[scope]?.mode === "held" ? RE_ANCHOR : null;
    return line === null ? [] : [line];
  });
  return [...new Set(lines)];
}

/** Capitalised for a person, unless the line opens with a team's name, which is a slug and keeps its spelling. */
function sentence(text: string, teams: string[]): string {
  const opensWithTeam = teams.some((team) => [`${team} `, `${team}'s `, `${team}' `].some((start) => text.startsWith(start)));
  return opensWithTeam ? text : text.charAt(0).toUpperCase() + text.slice(1);
}

function steps(lines: string[]): Action {
  return { type: "steps", label: "Show steps…", steps: lines };
}

/** Whether this Mac reads the org's shared data as it last accepted it, and which scopes are held and why. */
export function orgTrustRow(p: Probes): Row | null {
  const state = orgLayoutState(p);
  if (state.kind === "none") return null;
  const org = state.slug;
  const base = {
    id: ORG_TRUST_ROW_ID,
    kind: "tool" as const,
    title: "Signed org data",
    why: "rt reads the org's settings, roster, packs and secrets only as this Mac last accepted them, checked against their signatures.",
    required: false,
    recheck: "on-activate" as const,
  };
  if (!orgIsSigned(org, p.home)) return row({ ...base, status: "skipped", detail: "Your org's data is not signed yet, so there is nothing to check" });
  const branch = trustRecordBranchOf(org, p.home);
  if (branch === null) {
    return row({ ...base, status: "needs-you", detail: "Your org copy is not on a branch, so rt cannot tell which trust record to read", action: steps(["Switch the org copy back to the org's data branch: rt team status names it"]) });
  }
  const you = readTeamLocal(p, org).forgeUsername ?? "<your username>";
  const accept = "Then run: rt team anchor accept";
  const reAnchor = [`Ask an org admin to re-anchor this Mac: rt team anchor issue ${you}`, accept];
  let record: TrustRecord | null;
  try {
    record = loadTrustRecord(org, branch, p.home);
  } catch {
    return row({ ...base, status: "needs-you", detail: sentence(RE_ANCHOR, []), action: steps(reAnchor) });
  }
  if (record === null) {
    const ask = `Ask an org admin to anchor this Mac: rt team anchor issue ${you}`;
    return row({ ...base, status: "needs-you", detail: ask, action: steps([ask, accept]) });
  }
  const lines = heldLines(record);
  if (lines.length === 0) return row({ ...base, status: "ready", detail: "Every part of the org this Mac reads is checked and accepted" });
  const teams = Object.keys({ ...record.serve, ...record.outcomes }).filter((s) => s !== "org").map((s) => s.slice("team:".length));
  const shown = lines.filter((line) => line !== RE_ANCHOR).map((line) => sentence(line, teams));
  const remedy = lines.includes(RE_ANCHOR) ? reAnchor : [];
  return row({ ...base, status: "needs-you", detail: sentence(lines.join("; "), teams), action: steps([...shown, ...remedy]) });
}
