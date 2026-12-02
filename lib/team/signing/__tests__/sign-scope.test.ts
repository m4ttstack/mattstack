import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { manifestHash, signedBytes } from "../manifest.ts";
import type { ScopeSnapshot } from "../scopes.ts";
import { buildBody, checkShape, signScope } from "../sign-scope.ts";
import { fileSigner, verifySig, type Signer } from "../sshsig.ts";
import type { FileEntry, Manifest, OrgIdentity } from "../types.ts";
import { makeKey } from "./keys.ts";

let tmp: string;
let signer: Signer;
beforeAll(async () => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "rt-sign-scope-")));
  signer = await fileSigner("dev2", await makeKey(tmp, "dev2"));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const org: OrgIdentity = { host: "github.com", path: "acme/org" };
const entries: FileEntry[] = [
  { path: "mattstack/teams/widgets/z.md", mode: "100644", sha256: "2".repeat(64) },
  { path: "mattstack/teams/widgets/settings.team.jsonc", mode: "100644", sha256: "1".repeat(64) },
];
const sorted = [...entries].reverse();
const snap = (over: Partial<ScopeSnapshot> = {}): ScopeSnapshot => ({ entries: sorted, manifestOid: "f".repeat(40), violations: [], ...over });
const base = () => ({ org, branch: "main", scope: "team:widgets" as const, entries, signer });

describe("signScope", () => {
  test("a fresh scope signs at seq 1 with no prev, and the signature verifies", async () => {
    const m = await signScope({ ...base(), prev: null });
    expect(m.body).toMatchObject({ v: 1, seq: 1, prev: null, org, branch: "main", scope: "team:widgets", signer: { username: "dev2", fingerprint: signer.fingerprint } });
    expect(m.body.files).toEqual(sorted);
    expect(await verifySig(signedBytes(m.body), m.sig, "dev2", signer.publicKey)).toBe(true);
  });

  test("the next link chains by seq and prev hash", async () => {
    const m1 = await signScope({ ...base(), prev: null });
    const m2 = await signScope({ ...base(), prev: m1 });
    expect(m2.body).toMatchObject({ seq: 2, prev: manifestHash(m1) });
    expect(buildBody({ ...base(), prev: m2 })).toMatchObject({ seq: 3, prev: manifestHash(m2) });
  });

  test("buildBody does not reorder the caller's entries", () => {
    const mine = [...entries];
    buildBody({ ...base(), entries: mine, prev: null });
    expect(mine).toEqual(entries);
  });
});

describe("checkShape", () => {
  let m1: Manifest;
  let m2: Manifest;
  beforeAll(async () => {
    m1 = await signScope({ ...base(), prev: null });
    m2 = await signScope({ ...base(), prev: m1 });
  });
  const ok = () => ({ manifest: m2, snapshot: snap(), org, branch: "main", scope: "team:widgets" as const, previous: m1 });

  test("passes a matching link and names each failure", () => {
    expect(checkShape(ok())).toBeNull();
    expect(checkShape({ ...ok(), snapshot: snap({ entries: [...sorted, { path: "mattstack/teams/widgets/zz", mode: "100644", sha256: "3".repeat(64) }] }) })).toBe("files");
    expect(checkShape({ ...ok(), branch: "trial" })).toBe("identity");
    expect(checkShape({ ...ok(), org: { host: "github.com", path: "fork/acme" } })).toBe("identity");
    expect(checkShape({ ...ok(), previous: m2 })).toBe("seq");
    expect(checkShape({ ...ok(), snapshot: snap({ violations: ["mattstack/teams/widgets/link: not a regular file (mode 120000)"] }) })).toBe("violation");
  });

  test("a file whose mode or content changed, or a missing file, fails files", () => {
    expect(checkShape({ ...ok(), snapshot: snap({ entries: [sorted[0]!, { ...sorted[1]!, mode: "100755" }] }) })).toBe("files");
    expect(checkShape({ ...ok(), snapshot: snap({ entries: [sorted[0]!, { ...sorted[1]!, sha256: "9".repeat(64) }] }) })).toBe("files");
    expect(checkShape({ ...ok(), snapshot: snap({ entries: [sorted[0]!] }) })).toBe("files");
  });

  test("another scope, the right seq with the wrong prev, and genesis rules", () => {
    expect(checkShape({ ...ok(), scope: "team:gadgets" })).toBe("identity");
    const otherM1: Manifest = { ...m1, sig: `${m1.sig}x` };
    expect(checkShape({ ...ok(), previous: otherM1 })).toBe("prev");
    expect(checkShape({ ...ok(), manifest: m1, previous: null })).toBeNull();
    expect(checkShape({ ...ok(), manifest: m2, previous: null })).toBe("seq");
  });
});
