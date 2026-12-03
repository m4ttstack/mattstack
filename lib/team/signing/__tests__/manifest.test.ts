import { describe, expect, test } from "bun:test";
import { canonicalBytes, sha256Hex } from "../canonical.ts";
import { KEYS_REL, manifestHash, manifestPath, parseManifest, serializeManifest, signedBytes } from "../manifest.ts";
import { FORGE_HANDLE_RE, SIGNED_LAYOUT, scopeDirName, type Manifest, type ManifestBody } from "../types.ts";

function sampleManifest(): Manifest {
  return {
    body: {
      v: 1,
      org: { host: "github.com", path: "acme/org" },
      branch: "main",
      scope: "team:widgets",
      seq: 2,
      prev: "a".repeat(64),
      files: [
        { path: "mattstack/teams/widgets/plugin/x.md", mode: "100644", sha256: "b".repeat(64) },
        { path: "mattstack/teams/widgets/settings.team.jsonc", mode: "100755", sha256: "c".repeat(64) },
      ],
      signer: { username: "dev2", fingerprint: "SHA256:abc" },
      generation: "e".repeat(64),
    },
    sig: "-----BEGIN SSH SIGNATURE-----\nxyz\n-----END SSH SIGNATURE-----\n",
  };
}

function withBody(patch: Partial<ManifestBody>): Manifest {
  const m = sampleManifest();
  return { ...m, body: { ...m.body, ...patch } };
}

function withFiles(paths: string[]): Manifest {
  return withBody({ files: paths.map((path) => ({ path, mode: "100644" as const, sha256: "d".repeat(64) })) });
}

function withMode(mode: string): Manifest {
  const m = sampleManifest();
  return { ...m, body: { ...m.body, files: [{ ...m.body.files[0]!, mode: mode as "100644" }] } };
}

function withSigner(username: string): Manifest {
  return withBody({ signer: { username, fingerprint: "SHA256:abc" } });
}

describe("canonicalBytes", () => {
  test("sorts keys recursively and drops whitespace", () => {
    expect(new TextDecoder().decode(canonicalBytes({ b: 1, a: { d: 2, c: [3, { f: 1, e: 0 }] } })))
      .toBe('{"a":{"c":[3,{"e":0,"f":1}],"d":2},"b":1}');
  });

  test("sha256Hex hashes strings and bytes alike", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex(new TextEncoder().encode("abc"))).toBe(sha256Hex("abc"));
  });
});

describe("manifest", () => {
  test("round-trips and hashes stably", () => {
    const m = sampleManifest();
    expect(parseManifest(serializeManifest(m))).toEqual(m);
    expect(manifestHash(m)).toBe(manifestHash(parseManifest(serializeManifest(m))!));
    expect(serializeManifest(m).endsWith("}\n")).toBe(true);
  });

  test("the signed bytes are the canonical body, and the hash covers the signature", () => {
    const m = sampleManifest();
    expect(signedBytes(m.body)).toEqual(canonicalBytes(m.body));
    expect(manifestHash(m)).not.toBe(manifestHash({ ...m, sig: `${m.sig}x` }));
  });

  test("rejects seq 1 with a prev, seq 2 without one, unsorted files, a symlink mode, an extra key, a signer that is not a forge handle", () => {
    for (const bad of [withBody({ seq: 1, prev: "a".repeat(64) }), withBody({ seq: 2, prev: null }), withFiles(["b", "a"]), withMode("120000"), { ...sampleManifest(), extra: 1 }, withSigner("../x\nevil")])
      expect(parseManifest(JSON.stringify(bad))).toBeNull();
  });

  test("rejects a wrong version, a non-integer seq, duplicate files, extra keys in the body, a file or the signer, and bad JSON", () => {
    const m = sampleManifest();
    for (const bad of [
      withBody({ v: 2 as 1 }),
      withBody({ seq: 0, prev: null }),
      withBody({ seq: 2.5 }),
      withFiles(["a", "a"]),
      { ...m, body: { ...m.body, extra: 1 } },
      { ...m, body: { ...m.body, files: [{ ...m.body.files[0]!, extra: 1 }] } },
      { ...m, body: { ...m.body, signer: { ...m.body.signer, extra: 1 } } },
      { ...m, body: { ...m.body, org: { ...m.body.org, extra: 1 } } },
      withBody({ scope: "team:" as "org" }),
      withBody({ scope: "teams" as "org" }),
      { body: m.body },
      withBody({ prev: "A".repeat(64) }),
      withBody({ prev: "g".repeat(64) }),
      { ...m, body: { ...m.body, files: [{ ...m.body.files[0]!, sha256: "z".repeat(64) }] } },
      withBody({ branch: "" }),
      { ...m, sig: "" },
      withBody({ org: { host: "", path: "acme/org" } }),
      withBody({ signer: { username: "dev2", fingerprint: "" } }),
      withFiles(["a\0b"]),
      withBody({ scope: "team:Widgets" as "org" }),
      withFiles(["a", "B"]),
    ])
      expect(parseManifest(JSON.stringify(bad))).toBeNull();
    expect(parseManifest("{")).toBeNull();
    expect(parseManifest("null")).toBeNull();
  });

  test("a team manifest names the org link that added the team, and an org manifest names none", () => {
    const { generation: _, ...noGeneration } = sampleManifest().body;
    const org = { ...noGeneration, scope: "org" as const, files: [{ path: "mattstack/org/settings.org.jsonc", mode: "100644" as const, sha256: "b".repeat(64) }] };
    expect(parseManifest(JSON.stringify({ ...sampleManifest(), body: org }))).not.toBeNull();
    for (const bad of [
      { ...sampleManifest(), body: noGeneration },
      withBody({ generation: "E".repeat(64) }),
      withBody({ generation: "" }),
      withBody({ generation: null as unknown as string }),
      { ...sampleManifest(), body: { ...org, generation: "e".repeat(64) } },
    ])
      expect(parseManifest(JSON.stringify(bad))).toBeNull();
  });

  test("accepts only the armor ssh-keygen writes, so one signature cannot hash as two links", () => {
    const body = "A".repeat(150);
    const armor = (lines: string[], tail = "\n") => `-----BEGIN SSH SIGNATURE-----\n${lines.join("\n")}\n-----END SSH SIGNATURE-----${tail}`;
    const canonical = armor([body.slice(0, 70), body.slice(70, 140), body.slice(140)]);
    expect(parseManifest(JSON.stringify({ ...sampleManifest(), sig: canonical }))).not.toBeNull();
    for (const sig of [`${canonical}\n`, armor([body.slice(0, 75), body.slice(75)]), armor([body]), armor([body.slice(0, 70), body.slice(70, 140), body.slice(140)], ""), ` ${canonical}`, armor(["A!"])]) {
      expect(parseManifest(JSON.stringify({ ...sampleManifest(), sig }))).toBeNull();
    }
  });

  test("canonical bytes keep an own __proto__ key", () => {
    const withProto = JSON.parse('{"__proto__": {"x": 1}, "a": 1}') as unknown;
    expect(new TextDecoder().decode(canonicalBytes(withProto))).toBe('{"__proto__":{"x":1},"a":1}');
    expect(sha256Hex(canonicalBytes(withProto))).not.toBe(sha256Hex(canonicalBytes({ a: 1 })));
  });

  test("files are ordered by UTF-8 bytes, not by locale", () => {
    expect(parseManifest(JSON.stringify(withFiles(["B", "a"])))).not.toBeNull();
    expect(parseManifest(JSON.stringify(withFiles(["z", "\u00e9"])))).not.toBeNull();
    expect(parseManifest(JSON.stringify(withFiles(["\uFFFD", "\u{1F600}"])))).not.toBeNull();
    expect(parseManifest(JSON.stringify(withFiles(["\u{1F600}", "\uFFFD"])))).toBeNull();
  });

  test("manifestPath", () => {
    expect(manifestPath("org")).toBe("mattstack/manifest.json");
    expect(manifestPath("team:widgets")).toBe("mattstack/teams/widgets/manifest.json");
  });

  test("shared constants", () => {
    expect(KEYS_REL).toBe("mattstack/org/keys.json");
    expect(SIGNED_LAYOUT).toBe(6);
    expect(scopeDirName("org")).toBe("org");
    expect(scopeDirName("team:widgets")).toBe("team-widgets");
    expect(FORGE_HANDLE_RE.test("dev-1")).toBe(true);
    expect(FORGE_HANDLE_RE.test("-dev")).toBe(false);
  });

  test("a GitLab username up to 255 characters is a forge handle, and a manifest it signs round-trips", () => {
    const long = `d${"e".repeat(39)}`;
    expect(FORGE_HANDLE_RE.test(`d${"e".repeat(254)}`)).toBe(true);
    expect(FORGE_HANDLE_RE.test(`d${"e".repeat(255)}`)).toBe(false);
    const m = withBody({ signer: { username: long, fingerprint: "SHA256:abc" } });
    expect(parseManifest(serializeManifest(m))).toEqual(m);
  });
});
