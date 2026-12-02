import { describe, expect, test } from "bun:test";
import type { OrgRoles } from "../../../../packages/rt-client/src/settings/active-team.ts";
import { classifyOrgLink, keyChangeRefusal, orgLinkRefusal, parseKeyDirectory, parseKeyDirectoryStrict, promotedOwners, signerKeyFor, teamLinkRefusal, type KeyDirectory, type OrgState } from "../authority.ts";
import { KEYS_REL } from "../manifest.ts";

const rolesA: OrgRoles = { owners: ["owner1"], admins: ["dev1", "dev5"], teams: { widgets: { owners: ["dev2"] }, gadgets: { owners: ["dev6"] } } };
const keysA: KeyDirectory = { owner1: ["ssh-ed25519 OWNER1"], dev1: ["ssh-ed25519 DEV1"], dev2: ["ssh-ed25519 DEV2"], dev5: ["ssh-ed25519 DEV5"] };

function state(roles: OrgRoles = rolesA, keys: KeyDirectory = keysA, extra: Record<string, unknown> = {}): OrgState {
  return { roles, keys, storeText: JSON.stringify({ "mattstack.org": roles, ...extra }, null, 2), layout: 6 };
}

const org = state();
const withRoles = (patch: Partial<OrgRoles>) => state({ ...rolesA, ...patch });
const withKeys = (patch: KeyDirectory) => state(rolesA, { ...keysA, ...patch });
const asSigner = (signer: string, next = withRoles({ admins: [...rolesA.admins, "dev7"] })) => ({ prior: org, next, signer, kind: "normal" as const });

describe("roster moves at the signed layout", () => {
  const roster = (teams: string[]) => state(rolesA, keysA, { "mattstack.roster": [{ username: "dev3", teams }] });
  test("a team owner's roster move is never a normal org link: it reads as a recovery, which a team owner cannot pass", () => {
    const [prior, next] = [roster(["gadgets"]), roster(["gadgets", "widgets"])];
    expect(classifyOrgLink({ prior, next, signer: "dev2", changedPaths: ["mattstack/org/settings.org.jsonc"] })).toBe("recovery");
    expect(orgLinkRefusal({ prior, next, signer: "dev2", kind: "normal" })).not.toBeNull();
  });
  test("an admin's roster move is a normal link the verifier accepts", () => {
    expect(orgLinkRefusal({ prior: roster(["gadgets"]), next: roster(["widgets"]), signer: "dev1", kind: "normal" })).toBeNull();
  });
});

describe("org links", () => {
  test("a member cannot sign an org link", () => expect(orgLinkRefusal(asSigner("dev3"))).not.toBeNull());
  test("a team owner cannot sign a normal org link", () => expect(orgLinkRefusal(asSigner("dev2"))).not.toBeNull());
  test("an admin may add an admin; an org owner may change owners", () => {
    expect(orgLinkRefusal(asSigner("dev1"))).toBeNull();
    expect(orgLinkRefusal(asSigner("owner1", withRoles({ owners: ["owner1", "dev1"] })))).toBeNull();
  });
  test("an admin cannot change owners by hand", () => expect(orgLinkRefusal(asSigner("dev1", withRoles({ owners: ["owner1", "dev1"] })))).toMatch(/org owner/));
  test("an edit cannot grant itself the role that approves it", () => expect(orgLinkRefusal(asSigner("dev3", withRoles({ admins: [...rolesA.admins, "dev3"] })))).not.toBeNull());
  test("a normal org link also runs the key rule", () => expect(orgLinkRefusal(asSigner("dev1", withKeys({ owner1: ["ssh-ed25519 OWNER1", "ssh-ed25519 PLANTED"] })))).not.toBeNull());
  test("a malformed roles block in the next state is refused even for an org owner", () => {
    const next: OrgState = { ...org, storeText: JSON.stringify({ "mattstack.org": { admins: "dev1", teams: {} } }) };
    expect(orgLinkRefusal({ prior: org, next, signer: "owner1", kind: "normal" })).not.toBeNull();
  });
  test("a malformed roles block or unparseable store is refused for recovery and self-service links too", () => {
    const malformed: OrgState = { ...withRoles({ owners: ["dev9"] }), storeText: JSON.stringify({ "mattstack.org": { owners: ["dev9"], admins: "dev1", teams: {} } }) };
    expect(orgLinkRefusal({ prior: org, next: malformed, signer: "dev9", kind: "recovery" })).not.toBeNull();
    expect(orgLinkRefusal({ prior: org, next: { ...org, storeText: "{ nope" }, signer: "dev2", kind: "self-service" })).not.toBeNull();
  });
  test("a recovery link must name at least one org owner", () => {
    expect(orgLinkRefusal({ prior: org, next: withRoles({ owners: [], admins: [] }), signer: "dev9", kind: "recovery" })).toMatch(/owner/);
    expect(orgLinkRefusal({ prior: org, next: withRoles({ owners: ["dev9"] }), signer: "dev9", kind: "recovery" })).toBeNull();
  });
  test("a malformed key directory is refused for every kind of link, while an absent one reads as empty", () => {
    for (const kind of ["normal", "self-service", "recovery"] as const) {
      expect(orgLinkRefusal({ prior: org, next: { ...withRoles({ owners: ["owner1"] }), keys: {}, keysMalformed: true }, signer: "owner1", kind })).toMatch(/keys/);
    }
    expect(parseKeyDirectory(null)).toEqual({});
    expect(parseKeyDirectoryStrict('{"dev1": "x"}')).toBeNull();
    expect(parseKeyDirectoryStrict(null)).toEqual({});
  });
  test("an absent prior org store reads as empty", () => {
    expect(orgLinkRefusal({ prior: { ...org, storeText: null }, next: org, signer: "owner1", kind: "normal" })).toBeNull();
  });
  test("an org store that does not parse is refused", () => {
    expect(orgLinkRefusal({ prior: org, next: { ...org, storeText: "{ nope" }, signer: "owner1", kind: "normal" })).not.toBeNull();
  });
  test("self-service and recovery links are left to the live checks", () => {
    expect(orgLinkRefusal({ prior: org, next: withKeys({ dev2: ["ssh-ed25519 NEW"] }), signer: "dev2", kind: "self-service" })).toBeNull();
    expect(orgLinkRefusal({ prior: org, next: withRoles({ owners: ["dev9"] }), signer: "dev9", kind: "recovery" })).toBeNull();
  });
});

describe("key directory", () => {
  test("an admin cannot add a key under an org owner's name", () => expect(keyChangeRefusal({ prior: org, next: withKeys({ owner1: ["ssh-ed25519 OWNER1", "ssh-ed25519 X"] }), signer: "dev1" })).not.toBeNull());
  test("an admin cannot plant a key for someone the same link makes an org owner", () => {
    const next = state({ ...rolesA, owners: ["owner1", "dev5"] }, { ...keysA, dev5: ["ssh-ed25519 DEV5", "ssh-ed25519 X"] });
    expect(keyChangeRefusal({ prior: org, next, signer: "dev1" })).not.toBeNull();
  });
  test("an admin may add a key for another admin or a team owner", () => {
    expect(keyChangeRefusal({ prior: org, next: withKeys({ dev5: ["ssh-ed25519 DEV5", "ssh-ed25519 X"] }), signer: "dev1" })).toBeNull();
    expect(keyChangeRefusal({ prior: org, next: withKeys({ dev6: ["ssh-ed25519 X"] }), signer: "dev1" })).toBeNull();
  });
  test("an org owner may change any entry, and anyone may change their own", () => {
    expect(keyChangeRefusal({ prior: org, next: withKeys({ dev1: [] }), signer: "owner1" })).toBeNull();
    expect(keyChangeRefusal({ prior: org, next: withKeys({ owner1: ["ssh-ed25519 NEW"] }), signer: "owner1" })).toBeNull();
    expect(keyChangeRefusal({ prior: org, next: withKeys({ dev2: ["ssh-ed25519 NEW"] }), signer: "dev2" })).toBeNull();
  });
  test("a team owner cannot change someone else's entry", () => expect(keyChangeRefusal({ prior: org, next: withKeys({ dev6: ["ssh-ed25519 X"] }), signer: "dev2" })).not.toBeNull());
  test("reordering an entry is not a change", () => {
    const prior = withKeys({ dev1: ["ssh-ed25519 A", "ssh-ed25519 B"] });
    expect(keyChangeRefusal({ prior, next: withKeys({ dev1: ["ssh-ed25519 B", "ssh-ed25519 A"] }), signer: "dev2" })).toBeNull();
  });
  test("parseKeyDirectory reads a map of usernames to keys, else is empty", () => {
    expect(parseKeyDirectory(JSON.stringify(keysA))).toEqual(keysA);
    for (const bad of [null, "", "{", "[]", JSON.stringify({ dev1: "ssh-ed25519 X" }), JSON.stringify({ dev1: [1] }), JSON.stringify({ "../x": ["ssh-ed25519 X"] })]) expect(parseKeyDirectory(bad)).toEqual({});
  });
  test("usernames match case-insensitively, and a case-only rename of an entry is not a change", () => {
    const prior = state(rolesA, { ...keysA, DEV2: ["ssh-ed25519 DEV2"] });
    delete (prior.keys as KeyDirectory).dev2;
    expect(keyChangeRefusal({ prior, next: state(rolesA, { ...keysA, dev2: ["ssh-ed25519 NEW"] }), signer: "Dev2" })).toBeNull();
    const renamed: KeyDirectory = { ...keysA, DEV1: keysA.dev1! };
    delete renamed.dev1;
    expect(keyChangeRefusal({ prior: org, next: state(rolesA, renamed), signer: "dev3" })).toBeNull();
  });
  test("with no owners listed the admins hold org-owner entries", () => {
    const noOwners: OrgRoles = { owners: [], admins: ["dev1", "dev5"], teams: { widgets: { owners: ["dev2"] } } };
    const prior = state(noOwners);
    expect(keyChangeRefusal({ prior, next: state(noOwners, { ...keysA, dev5: ["ssh-ed25519 X"] }), signer: "dev1" })).toBeNull();
    expect(keyChangeRefusal({ prior, next: state(noOwners, { ...keysA, dev5: ["ssh-ed25519 X"] }), signer: "dev2" })).not.toBeNull();
  });
});

describe("classifyOrgLink", () => {
  const ownKey = { prior: org, next: withKeys({ dev2: ["ssh-ed25519 DEV2", "ssh-ed25519 NEW"] }), signer: "dev2", changedPaths: [KEYS_REL] };
  test("a role holder changing only their own entry with a new key is self-service", () => expect(classifyOrgLink(ownKey)).toBe("self-service"));
  test("a self-service link that also changes roles is not self-service", () => {
    const next = state({ ...rolesA, admins: [...rolesA.admins, "dev2"] }, ownKey.next.keys);
    expect(classifyOrgLink({ ...ownKey, next, changedPaths: [KEYS_REL, "mattstack/org/settings.org.jsonc"] })).toBe("recovery");
  });
  test("a self-service link that also changes another file is not self-service", () => expect(classifyOrgLink({ ...ownKey, changedPaths: [KEYS_REL, ".claude-plugin/marketplace.json"] })).toBe("recovery"));
  test("a role holder signing with a listed key who changes only their own entry is self-service: a lost Mac's key removed", () => {
    const prior = withKeys({ dev2: ["ssh-ed25519 DEV2", "ssh-ed25519 LOST"] });
    const next = withKeys({ dev2: ["ssh-ed25519 DEV2"] });
    const kind = classifyOrgLink({ prior, next, signer: "dev2", changedPaths: [KEYS_REL] });
    expect(kind).toBe("self-service");
    expect(orgLinkRefusal({ prior, next, signer: "dev2", kind })).toBeNull();
  });
  test("a link that touches keys.json without changing any entry is not self-service", () => expect(classifyOrgLink({ ...ownKey, next: org })).toBe("recovery"));
  test("a link changing someone else's entry is not self-service", () => expect(classifyOrgLink({ ...ownKey, next: withKeys({ dev6: ["ssh-ed25519 NEW"] }) })).toBe("recovery"));
  test("a team owner's org link that is not self-service is a recovery link, so a team owner who is a repo admin can recover", () => {
    expect(classifyOrgLink({ prior: org, next: withRoles({ owners: ["dev2"] }), signer: "dev2", changedPaths: ["mattstack/org/settings.org.jsonc"] })).toBe("recovery");
    expect(classifyOrgLink({ prior: org, next: withRoles({ admins: [...rolesA.admins, "dev7"] }), signer: "dev1", changedPaths: ["mattstack/org/settings.org.jsonc"] })).toBe("normal");
  });
  test("a signer with no prior role is a recovery link", () => expect(classifyOrgLink({ ...ownKey, signer: "dev9", next: withRoles({ owners: ["dev9"] }), changedPaths: ["mattstack/org/settings.org.jsonc"] })).toBe("recovery"));
  test("an admin's ordinary link is normal", () => expect(classifyOrgLink({ prior: org, next: withRoles({ admins: [...rolesA.admins, "dev7"] }), signer: "dev1", changedPaths: ["mattstack/org/settings.org.jsonc"] })).toBe("normal"));
});

describe("promotions and teams", () => {
  test("promotedOwners lists new owners only", () => expect(promotedOwners(rolesA, { ...rolesA, owners: ["owner1", "dev4"] })).toEqual(["dev4"]));
  test("with no owners listed the admins are the owners, so a new admin is a promotion", () => {
    const noOwners: OrgRoles = { owners: [], admins: ["dev1"], teams: {} };
    expect(promotedOwners(noOwners, { ...noOwners, admins: ["dev1", "dev4"] })).toEqual(["dev4"]);
    expect(promotedOwners(noOwners, { ...noOwners, owners: ["dev1"] })).toEqual([]);
  });
  test("a team link needs that team's owner, an admin or an org owner", () => {
    expect(teamLinkRefusal({ org, team: "widgets", signer: "dev2" })).toBeNull();
    expect(teamLinkRefusal({ org, team: "gadgets", signer: "dev2" })).not.toBeNull();
    expect(teamLinkRefusal({ org, team: "gadgets", signer: "dev1" })).toBeNull();
    expect(teamLinkRefusal({ org, team: "gadgets", signer: "owner1" })).toBeNull();
    expect(teamLinkRefusal({ org, team: "widgets", signer: "dev3" })).not.toBeNull();
  });
  test("a team the org state does not list has no team links", () => expect(teamLinkRefusal({ org, team: "rogue", signer: "owner1" })).not.toBeNull());
  test("signerKeyFor: the directory for normal links and for self-service signed with a listed key; the forge otherwise", () => {
    expect(signerKeyFor({ kind: "normal", directoryFingerprints: ["SHA256:a"], fingerprint: "SHA256:a" })).toBe("directory");
    expect(signerKeyFor({ kind: "normal", directoryFingerprints: [], fingerprint: "SHA256:a" })).toBe("directory");
    expect(signerKeyFor({ kind: "self-service", directoryFingerprints: ["SHA256:a"], fingerprint: "SHA256:a" })).toBe("directory");
    expect(signerKeyFor({ kind: "self-service", directoryFingerprints: ["SHA256:a"], fingerprint: "SHA256:b" })).toBe("forge");
    expect(signerKeyFor({ kind: "recovery", directoryFingerprints: ["SHA256:a"], fingerprint: "SHA256:a" })).toBe("forge");
  });
});
