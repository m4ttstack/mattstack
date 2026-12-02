import { describe, expect, test } from "bun:test";
import { fakeProbes } from "../../../setup/__tests__/fakes.ts";
import { fakeGitHub, fakeGitLab, type FakeForgeOpts } from "../../__tests__/forge-fakes.ts";
import { addOwnSigningKey, forgeRefOf, listOwnSigningKeys, listSigningKeys, normalizeKey, removeOwnSigningKey, type ForgeRef } from "../forge-keys.ts";

const KEY_A = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const KEY_B = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const USERS = ["dev1", "dev2"];

const FORGES = {
  github: (opts: FakeForgeOpts) => {
    const forge = fakeGitHub(opts);
    return { forge, p: fakeProbes({ exec: forge.exec }), ref: forgeRefOf("git@github.com:acme/widgets.git", "token")! };
  },
  gitlab: (opts: FakeForgeOpts) => {
    const forge = fakeGitLab(opts);
    return { forge, p: fakeProbes({ exec: forge.exec }), ref: forgeRefOf("https://gitlab.com/acme/widgets.git", "token")! };
  },
};

describe("forgeRefOf", () => {
  test("reads provider, host, owner and repo from the remote", () => {
    expect(forgeRefOf("git@github.com:acme/widgets.git", "t")).toEqual<ForgeRef>({ provider: "github", host: "github.com", owner: "acme", repo: "widgets", token: "t" });
    expect(forgeRefOf("https://gitlab.com/acme/sub/widgets.git", null)).toEqual<ForgeRef>({ provider: "gitlab", host: "gitlab.com", owner: "acme", repo: "sub/widgets", token: null });
  });

  test("a GitHub host other than github.com is not a forge rt sends its token to", () => {
    expect(forgeRefOf("git@ghe.acme.example:acme/widgets.git", "t")).toBeNull();
  });

  test("a GitHub call names github.com, so an ambient GH_HOST cannot redirect the token", async () => {
    const envs: (Record<string, string> | undefined)[] = [];
    const forge = fakeGitHub({ users: USERS });
    const p = fakeProbes({ exec: (argv, o) => (envs.push(o?.env as Record<string, string> | undefined), forge.exec(argv, o)) });
    await listSigningKeys(p, forgeRefOf("git@github.com:acme/widgets.git", "t")!, "dev1");
    expect(envs[0]).toMatchObject({ GH_HOST: "github.com", GH_TOKEN: "t" });
  });

  test("a remote that names no forge is null", () => {
    expect(forgeRefOf("/tmp/some/repo", null)).toBeNull();
  });
});

test("normalizeKey drops the comment and trims", () => expect(normalizeKey("ssh-ed25519 AAAA mattstack mac\n")).toBe("ssh-ed25519 AAAA"));

for (const [name, make] of Object.entries(FORGES)) {
  describe(`forge signing keys: ${name}`, () => {
    test("an added key is listed for that user, comment-free", async () => {
      const { p, ref } = make({ users: USERS, caller: "dev1" });
      const added = await addOwnSigningKey(p, ref, "mattstack mac1", `${KEY_A} mattstack`);
      expect("id" in added).toBe(true);
      expect(await listSigningKeys(p, ref, "dev1")).toEqual([KEY_A]);
      expect(await listSigningKeys(p, ref, "dev2")).toEqual([]);
    });

    test("the caller's own keys come back with id and title", async () => {
      const { p, ref } = make({ users: USERS, caller: "dev1", signingKeys: { dev1: [{ title: "laptop", key: `${KEY_B} me@laptop`, usage: "signing" }] } });
      const added = await addOwnSigningKey(p, ref, "mattstack mac1", KEY_A);
      if (!("id" in added)) throw new Error(added.refused);
      const own = await listOwnSigningKeys(p, ref);
      expect(own).toEqual([
        expect.objectContaining({ id: expect.any(String), title: "laptop", key: KEY_B }),
        expect.objectContaining({ id: added.id, title: "mattstack mac1", key: KEY_A }),
      ]);
    });

    test("a lookup failure is unknown", async () => {
      for (const outage of ["timeout", 502, 401] as const) {
        const { p, ref } = make({ users: USERS, outage });
        expect(await listSigningKeys(p, ref, "dev1")).toBe("unknown");
        expect(await listOwnSigningKeys(p, ref)).toBe("unknown");
      }
    });

    test("an account the forge does not know has no keys", async () => {
      const { p, ref } = make({ users: USERS });
      expect(await listSigningKeys(p, ref, "ghost")).toEqual([]);
    });

    test("a refused add says why", async () => {
      const { p, ref } = make({ users: USERS, caller: "dev1", signingKeys: { dev1: [{ title: "x", key: KEY_A, usage: "signing" }] } });
      const r = await addOwnSigningKey(p, ref, "mattstack mac1", KEY_A);
      expect("refused" in r && r.refused.length > 0).toBe(true);
    });

    test("remove deletes only the given id", async () => {
      const { p, ref } = make({ users: USERS, caller: "dev1" });
      const a = await addOwnSigningKey(p, ref, "mattstack a", KEY_A);
      const b = await addOwnSigningKey(p, ref, "mattstack b", KEY_B);
      if (!("id" in a) || !("id" in b)) throw new Error("add refused");
      expect(await removeOwnSigningKey(p, ref, a.id)).toBe(true);
      expect(await listSigningKeys(p, ref, "dev1")).toEqual([KEY_B]);
    });

    test("removing a key that is already gone counts as removed; an outage does not", async () => {
      expect(await removeOwnSigningKey(make({ users: USERS }).p, make({ users: USERS }).ref, "999")).toBe(true);
      const down = make({ users: USERS, outage: 502 });
      expect(await removeOwnSigningKey(down.p, down.ref, "1")).toBe(false);
    });
  });
}

describe("GitLab key usage", () => {
  test("own keys carry GitLab's usage_type", async () => {
    const { p, ref } = FORGES.gitlab({ users: USERS, caller: "dev1", signingKeys: { dev1: [{ title: "a", key: KEY_A, usage: "signing" }, { title: "b", key: KEY_B }] } });
    expect(((await listOwnSigningKeys(p, ref)) as { usage?: string }[]).map((k) => k.usage)).toEqual(["signing", "auth_and_signing"]);
  });

  test("an auth-only GitLab key is not a signing key", async () => {
    const { p, ref } = FORGES.gitlab({
      users: USERS,
      signingKeys: { dev1: [{ title: "auth", key: KEY_A, usage: "auth" }, { title: "both", key: KEY_B }] },
    });
    expect(await listSigningKeys(p, ref, "dev1")).toEqual([KEY_B]);
  });

  test("an added GitLab key is a signing key", async () => {
    const { forge, p, ref } = FORGES.gitlab({ users: USERS, caller: "dev1" });
    await addOwnSigningKey(p, ref, "mattstack mac1", KEY_A);
    expect(forge.keys().dev1?.[0]?.usage).toBe("signing");
  });

  test("own keys leave out auth-only ones", async () => {
    const { p, ref } = FORGES.gitlab({ users: USERS, caller: "dev1", signingKeys: { dev1: [{ title: "auth", key: KEY_A, usage: "auth" }] } });
    expect(await listOwnSigningKeys(p, ref)).toEqual([]);
  });
});

describe("tokens that cannot reach the signing-key list", () => {
  test("GitHub's 404 for a token without admin:ssh_signing_key is not a removal", async () => {
    const { p, ref } = FORGES.github({ users: USERS, caller: "dev1", signingKeys: { dev1: [{ title: "mattstack old", key: KEY_A }] }, keyScopeMissing: true });
    expect(await removeOwnSigningKey(p, ref, "1")).toBe(false);
    expect(await listOwnSigningKeys(p, ref)).toBe("no-scope");
  });
});

describe("GitLab key expiry", () => {
  test("an expired GitLab key is not listed as a signing key", async () => {
    const { p, ref } = FORGES.gitlab({
      users: USERS,
      signingKeys: { dev1: [{ title: "old", key: KEY_A, expires: "2020-01-01T00:00:00Z" }, { title: "new", key: KEY_B, expires: "2999-01-01T00:00:00Z" }] },
    });
    expect(await listSigningKeys(p, ref, "dev1")).toEqual([KEY_B]);
  });
});

describe("usher round 3: pinned host and credentials", () => {
  const envsOf = (make: typeof fakeGitHub, remote: string, token: string | null) => {
    const envs: Record<string, string>[] = [];
    const forge = make({ users: USERS });
    const p = fakeProbes({ exec: (argv, o) => (envs.push((o?.env ?? {}) as Record<string, string>), forge.exec(argv, o)) });
    return { envs, run: () => listSigningKeys(p, forgeRefOf(remote, token)!, "dev1") };
  };

  test("every glab call names the remote's host, gitlab.com included, and the user lookup goes through it too", async () => {
    const { envs, run } = envsOf(fakeGitLab, "https://gitlab.com/acme/widgets.git", "glpat");
    await run();
    expect(envs.length).toBe(2);
    for (const env of envs) expect(env).toMatchObject({ GITLAB_HOST: "gitlab.com", GITLAB_TOKEN: "glpat" });
  });

  test("with no token, the CLI's ambient env credentials are blanked so only its own login for the host is used", async () => {
    const gh = envsOf(fakeGitHub, "git@github.com:acme/widgets.git", null);
    await gh.run();
    expect(gh.envs[0]).toMatchObject({ GH_HOST: "github.com", GH_TOKEN: "", GITHUB_TOKEN: "" });
    const gl = envsOf(fakeGitLab, "https://gitlab.com/acme/widgets.git", null);
    await gl.run();
    for (const env of gl.envs) expect(env).toMatchObject({ GITLAB_HOST: "gitlab.com", GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" });
  });
});

describe("#1308 review: GitLab API host and protocol", () => {
  test("glab calls pin GITLAB_API_HOST to the remote's host and the API protocol to https", async () => {
    const envs: Record<string, string>[] = [];
    const forge = fakeGitLab({ users: USERS });
    const p = fakeProbes({ exec: (argv, o) => (envs.push((o?.env ?? {}) as Record<string, string>), forge.exec(argv, o)) });
    await listSigningKeys(p, forgeRefOf("https://gitlab.acme.dev/acme/widgets.git", "glpat")!, "dev1");
    for (const env of envs) expect(env).toMatchObject({ GITLAB_HOST: "gitlab.acme.dev", GITLAB_API_HOST: "gitlab.acme.dev", GLAB_API_PROTOCOL: "https", API_PROTOCOL: "https" });
  });
});
