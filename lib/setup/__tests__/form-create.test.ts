import { describe, expect, test } from "bun:test";
import { row, type Row } from "../contract.ts";
import { composeForm, createRows, type CreateInputs, type FormRow } from "../form.ts";
import type { PrepareRecord } from "../prepare.ts";
import { tokenCreateLink, tokenField } from "../token-create.ts";
import { fakeProbes } from "./fakes.ts";
import { brand } from "../../../packages/brand/src/index.ts";

const GITLAB = { provider: "gitlab" as const, host: "gitlab.example.com" };
const GITHUB = { provider: "github" as const, host: "github.com" };

function accountRow(id: string, status: Row["status"], detail: string): Row {
  return row({ id, kind: "account", title: id, why: "w", required: true, status, detail });
}

function prepare(over: Partial<PrepareRecord & { running: boolean }> = {}): PrepareRecord & { running: boolean } {
  return { stage: "macos", startedAt: "2026-10-30T09:00:00.000Z", pid: 4242, items: ["apple-clt"], failed: [], running: false, ...over };
}

function inputs(over: Partial<CreateInputs> = {}): CreateInputs {
  return {
    rows: new Map([["account.gitlab", accountRow("account.gitlab", "missing", "No GitLab account connected yet")]]),
    forge: GITLAB,
    ghSignedIn: false,
    cltInstalled: true,
    prepare: null,
    ...over,
  };
}

function pick(list: FormRow[], id: string): FormRow {
  const found = list.find((r) => r.id === id);
  if (!found) throw new Error(`no row ${id} in ${list.map((r) => r.id).join(", ")}`);
  return found;
}

describe("createRows", () => {
  test("the create section asks for an owner-scoped token with Create token", () => {
    const token = pick(createRows(inputs()), "forge.token");
    expect(token.title).toBe("GitLab");
    expect(token.subtext).toBe(`Lets ${brand.displayName} reach the team's repo and open MRs`);
    expect(token.state).toBe("todo");
    expect(token.action).toEqual({
      type: "connect",
      label: "Connect",
      integration: "gitlab",
      fields: [tokenField("gitlab", "owner")],
      create: { label: "Create token", url: tokenCreateLink("gitlab", "owner", "gitlab.example.com").url },
      verb: ["setup", "gitlab", "connect", "--host", "gitlab.example.com"],
    });

    const github = pick(createRows(inputs({ forge: GITHUB, rows: new Map([["account.github", accountRow("account.github", "missing", "No GitHub account connected yet")]]) })), "forge.token");
    expect(github.subtext).toBe(`Lets ${brand.displayName} reach the team's repo and open PRs`);
    expect(github.action).toMatchObject({ fields: [tokenField("github", "owner")], create: { label: "Create token", url: tokenCreateLink("github", "owner", "github.com").url } });
    expect(github.action && "verb" in github.action).toBe(false);
  });

  test("the create host goes to connect exactly as typed, and never a local or IP address", () => {
    const verbOf = (host: string) => {
      const action = pick(createRows(inputs({ forge: { provider: "gitlab", host } })), "forge.token").action;
      return action && "verb" in action ? action.verb : undefined;
    };
    expect(verbOf("GitLab.Example.com")).toEqual(["setup", "gitlab", "connect", "--host", "GitLab.Example.com"]);
    for (const host of ["gitlab.com", "localhost", "127.0.0.1", "10.0.0.5", "--json", "gitlab.example.com:8443"]) {
      expect(verbOf(host)).toBeUndefined();
    }
  });

  test("GitHub with gh signed in asks for no token", () => {
    const rows = new Map([["account.github", accountRow("account.github", "ready", "Signed in through the gh CLI as janedoe")]]);
    expect(createRows(inputs({ forge: GITHUB, rows, ghSignedIn: true }))).toEqual([]);
  });

  test("Create team waits for Command Line Tools", () => {
    const list = createRows(inputs({ cltInstalled: false, prepare: prepare({ running: true }) }));
    expect(list.map((r) => [r.id, r.state])).toEqual([["tool.clt", "busy"], ["forge.token", "todo"]]);
  });

  test("git too old: the tools row says why and offers Update", () => {
    const list = createRows(inputs({ cltInstalled: false, cltOutdated: "Git 2.24.3 is too old; rt needs 2.35 or newer", prepare: null }));
    const clt = list.find((r) => r.id === "tool.clt");
    expect(clt?.detail).toBe("Git 2.24.3 is too old; rt needs 2.35 or newer");
    expect(clt?.action).toEqual({ type: "install", label: "Update", tool: "apple-clt", via: "apple-clt" });
  });

  test("a stored token reads as connected", () => {
    const rows = new Map([["account.gitlab", accountRow("account.gitlab", "ready", "GitLab token works")]]);
    expect(createRows(inputs({ rows })).map((r) => [r.id, r.state, r.detail])).toEqual([["forge.token", "done", "Connected"]]);
  });
});

describe("composeForm create section", () => {
  const NO_SECRETS = { has: async () => null, hasAdmin: async () => null, ownAgeKey: async () => null };

  test("reads the chosen forge and host, and only this Mac's rows and the accounts", async () => {
    const p = fakeProbes({
      home: "/fake-home",
      exec: (argv) => (argv[0] === "xcode-select" || argv[0] === "git" ? { code: 0, stdout: "git version 2.50.1", stderr: "" } : { code: 1, stdout: "", stderr: "" }),
    });
    const form = await composeForm(p, { sections: ["create"], create: { forge: "gitlab", host: "gitlab.example.com" }, secrets: NO_SECRETS, orgs: [] });
    expect(Object.keys(form.sections)).toEqual(["create"]);
    const token = pick(form.sections.create!, "forge.token");
    expect(token.action).toMatchObject({ create: { url: tokenCreateLink("gitlab", "owner", "gitlab.example.com").url }, verb: ["setup", "gitlab", "connect", "--host", "gitlab.example.com"] });
    expect(form.stage).toBeNull();
    expect(p.calls.exec.some((argv) => argv[0] === "fast-browser")).toBe(false);
  });

  test("a GitLab create with no host reads gitlab.com", async () => {
    const p = fakeProbes({ home: "/fake-home", exec: () => ({ code: 0, stdout: "git version 2.50.1", stderr: "" }) });
    const form = await composeForm(p, { sections: ["create"], create: { forge: "gitlab", host: null }, secrets: NO_SECRETS, orgs: [] });
    const action = pick(form.sections.create!, "forge.token").action;
    expect(action).toMatchObject({ create: { url: tokenCreateLink("gitlab", "owner", "gitlab.com").url } });
    expect(action && "verb" in action).toBe(false);
  });
});
