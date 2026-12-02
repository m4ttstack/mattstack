import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { fakeProbes, realFsProbes } from "../../setup/__tests__/fakes.ts";
import { readInviteMovedFrom, readInviteRecords } from "../invite-records.ts";
import { readTeamLocal } from "../team-local.ts";
import { classifyLocate, cleanupMovedRecords, copyOrgRecords, runOrgMove, type LocateFn } from "../org-folder-move.ts";

const HOME = "/h";
const MS = `${HOME}/.mattstack`;
const RT = `${MS}/rt`;
const record = JSON.stringify({ createdByRt: false, joinedByRt: true, rtMayManageMembership: false, forgeUsername: "dev1" });
const invites = JSON.stringify({ dev2: { id: "i1", creatorSecret: "s", keyB64: "k", expiresAt: "2099-01-01T00:00:00.000Z" } });

/** The fake answers `exists(dir)` only for a `dirs` key, so every folder a test relies on is a key here. */
function dirsFor(root: string, folder: string): Record<string, string[]> {
  return { [root]: [folder], [`${root}/${folder}`]: [".git"], [`${root}/${folder}/.git`]: ["config"] };
}

function probes(files: Record<string, string>, dirs: Record<string, string[]> = {}) {
  return fakeProbes({ home: HOME, files, dirs: { [MS]: ["rt", "orgs", "teams"], [RT]: ["teams", "invites"], [`${RT}/teams`]: [], [`${RT}/invites`]: [], ...dirs } });
}

describe("copyOrgRecords", () => {
  test("copies both records to the org's name and stamps movedFrom", () => {
    const p = probes({ [`${RT}/teams/widgets.json`]: record, [`${RT}/invites/widgets.json`]: invites });
    expect(copyOrgRecords(p, "widgets", "acme")).toEqual({ teams: "copied", invites: "copied", trust: "none" });
    expect(readTeamLocal(p, "acme")).toMatchObject({ joinedByRt: true, forgeUsername: "dev1", movedFrom: "widgets" });
    expect(p.readFile(`${RT}/invites/acme.json`)).toBe(invites);
    expect(p.readFile(`${RT}/teams/widgets.json`)).toBe(record);
  });
  test("a record already under the org's name is left as it is", () => {
    const p = probes({ [`${RT}/teams/widgets.json`]: record, [`${RT}/teams/acme.json`]: '{"forgeUsername":"dev2"}' });
    expect(copyOrgRecords(p, "widgets", "acme")).toEqual({ teams: "present", invites: "none", trust: "none" });
    expect(p.readFile(`${RT}/teams/acme.json`)).toBe('{"forgeUsername":"dev2"}');
  });
  test("the copied record lands through a temp file renamed into place", () => {
    const p = probes({ [`${RT}/teams/widgets.json`]: record, [`${RT}/invites/widgets.json`]: invites });
    copyOrgRecords(p, "widgets", "acme");
    for (const kind of ["teams", "invites"]) {
      const target = `${RT}/${kind}/acme.json`;
      const into = p.calls.renames.find(([, b]) => b === target);
      expect(into?.[0].startsWith(`${RT}/${kind}/acme.json.`)).toBe(true);
      expect(p.exists(into![0])).toBe(false);
      expect(p.fileMode(target)).toBe(0o600);
    }
  });
  test("with no team record, the copied invites record carries movedFrom and its handles read as before", () => {
    const p = probes({ [`${RT}/invites/widgets.json`]: invites });
    expect(copyOrgRecords(p, "widgets", "acme")).toEqual({ teams: "none", invites: "copied", trust: "none" });
    expect(readInviteMovedFrom(p, "acme")).toBe("widgets");
    expect(Object.keys(readInviteRecords(p, "acme"))).toEqual(["dev2"]);
    expect(p.exists(`${RT}/teams/acme.json`)).toBe(false);
  });
  test("nothing to copy when folder and org agree or no record exists", () => {
    expect(copyOrgRecords(probes({ [`${RT}/teams/acme.json`]: record }), "acme", "acme")).toEqual({ teams: "present", invites: "none", trust: "none" });
    expect(copyOrgRecords(probes({}), "widgets", "acme")).toEqual({ teams: "none", invites: "none", trust: "none" });
  });
});

const HASH = "1".repeat(64);
const TRUST = `${RT}/trust`;
const trustRecord = (org: string) => JSON.stringify({ v: 1, org, branch: "main", serve: { org: { mode: "copy", manifestHash: HASH } } });

/** A trust folder for `org`: a record, one scope copy and the bootstrap marker, with every folder listed for the fake. */
function trustFiles(org: string): { files: Record<string, string>; dirs: Record<string, string[]> } {
  const base = `${TRUST}/${org}`;
  return {
    files: { [`${base}/main.json`]: trustRecord(org), [`${base}/copies/main/org/${HASH}/mattstack/org/settings.org.jsonc`]: "{}", [`${base}/bootstrapped`]: "" },
    dirs: { [`${RT}`]: ["teams", "invites", "trust"], [TRUST]: [org], [base]: ["main.json", "copies", "bootstrapped"], [`${base}/copies`]: ["main"], [`${base}/copies/main`]: ["org"], [`${base}/copies/main/org`]: [HASH], [`${base}/copies/main/org/${HASH}`]: ["mattstack"], [`${base}/copies/main/org/${HASH}/mattstack`]: ["org"], [`${base}/copies/main/org/${HASH}/mattstack/org`]: ["settings.org.jsonc"] },
  };
}

describe("the trust folder", () => {
  test("copies the trust folder to the org's name, with each record's org rewritten, and leaves the old one", () => {
    const t = trustFiles("widgets");
    const p = probes({ [`${RT}/teams/widgets.json`]: record, ...t.files }, t.dirs);
    expect(copyOrgRecords(p, "widgets", "acme")).toEqual({ teams: "copied", invites: "none", trust: "copied" });
    expect(JSON.parse(p.readFile(`${TRUST}/acme/main.json`)!)).toMatchObject({ org: "acme", branch: "main" });
    expect(p.readFile(`${TRUST}/acme/copies/main/org/${HASH}/mattstack/org/settings.org.jsonc`)).toBe("{}");
    expect(p.exists(`${TRUST}/acme/bootstrapped`)).toBe(true);
    expect(p.readFile(`${TRUST}/widgets/main.json`)).toBe(trustRecord("widgets"));
  });

  test("a trust folder already under the org's name is left as it is, and none to copy reads none", () => {
    const t = trustFiles("acme");
    expect(copyOrgRecords(probes({ ...t.files }, t.dirs), "widgets", "acme").trust).toBe("present");
    expect(copyOrgRecords(probes({}), "widgets", "acme").trust).toBe("none");
    expect(copyOrgRecords(probes({ ...t.files }, t.dirs), "acme", "acme").trust).toBe("present");
  });

  test("cleanup removes the old trust folder once its clone folder is gone, and keeps it while one exists", async () => {
    const moved = JSON.stringify({ joinedByRt: true, forgeUsername: "dev1", movedFrom: "widgets" });
    const t = trustFiles("widgets");
    const kept = probes({ [`${RT}/teams/acme.json`]: moved, ...t.files }, t.dirs);
    expect(await cleanupMovedRecords(kept, "acme", (name) => name === "widgets")).toEqual([]);
    expect(kept.exists(`${TRUST}/widgets/main.json`)).toBe(true);
    const gone = probes({ [`${RT}/teams/acme.json`]: moved, ...t.files }, t.dirs);
    expect(await cleanupMovedRecords(gone, "acme", () => false)).toContain(`${TRUST}/widgets`);
    expect(gone.exists(`${TRUST}/widgets/main.json`)).toBe(false);
  });

  test("a symlink, a writer's lock and a staging folder inside the trust folder are not copied", () => {
    const t = trustFiles("widgets");
    t.dirs[`${TRUST}/widgets`]!.push("main.json.lock", "evil");
    t.dirs[`${TRUST}/widgets/main.json.lock`] = [];
    t.dirs[`${TRUST}/widgets/copies/main/org`]!.push(`${"2".repeat(64)}.tmp-9-x`);
    t.dirs[`${TRUST}/widgets/copies/main/org/${"2".repeat(64)}.tmp-9-x`] = [];
    const p = probes({ [`${RT}/teams/widgets.json`]: record, ...t.files }, t.dirs);
    (p as unknown as { symlink(target: string, path: string): void }).symlink("/etc", `${TRUST}/widgets/evil`);
    expect(copyOrgRecords(p, "widgets", "acme").trust).toBe("copied");
    expect(p.exists(`${TRUST}/acme/main.json.lock`)).toBe(false);
    expect(p.exists(`${TRUST}/acme/copies/main/org/${"2".repeat(64)}.tmp-9-x`)).toBe(false);
    expect(p.readDir(`${TRUST}/acme`)).not.toContain("evil");
  });

  test("a staging folder a dead move left is cleared before the copy", () => {
    const t = trustFiles("widgets");
    t.dirs[TRUST]!.push("acme.4242.tmp");
    t.dirs[`${TRUST}/acme.4242.tmp`] = [];
    const p = probes({ [`${RT}/teams/widgets.json`]: record, ...t.files }, t.dirs);
    copyOrgRecords(p, "widgets", "acme");
    expect(p.exists(`${TRUST}/acme.4242.tmp`)).toBe(false);
  });

  test("an old trust folder is cleaned up through the trust folder's own tie, with no team or invite record", async () => {
    const t = trustFiles("widgets");
    const p = probes({ ...t.files }, t.dirs);
    expect(copyOrgRecords(p, "widgets", "acme")).toEqual({ teams: "none", invites: "none", trust: "copied" });
    expect(await cleanupMovedRecords(p, "acme", () => false)).toContain(`${TRUST}/widgets`);
    expect(p.exists(`${TRUST}/widgets/main.json`)).toBe(false);
    expect(p.exists(`${TRUST}/acme/moved-from`)).toBe(false);
  });

  test("a stale trust folder under the new name, not tied to this move, is set aside for the moving org's", () => {
    const t = trustFiles("widgets");
    const stale = trustFiles("acme");
    const p = probes({ [`${RT}/teams/widgets.json`]: record, ...t.files, ...stale.files }, { ...t.dirs, ...stale.dirs, [TRUST]: ["widgets", "acme"] });
    expect(copyOrgRecords(p, "widgets", "acme").trust).toBe("copied");
    expect(JSON.parse(p.readFile(`${TRUST}/acme/main.json`)!).org).toBe("acme");
    expect(p.readFile(`${TRUST}/acme/moved-from`)).toBe("widgets");
    expect(p.readDir(TRUST).some((n) => n.startsWith("acme.stale-"))).toBe(true);
  });

  test("the records stage waits for a trust writer's lock and copies only once it is released", async () => {
    const t = trustFiles("widgets");
    const marker = `${TRUST}/widgets/main.json.lock/writer`;
    const p = probes({ [`${RT}/teams/widgets.json`]: record, ...t.files, [marker]: `${Date.now()} ${process.pid}-writer` }, { ...t.dirs, ...dirsFor(`${MS}/orgs`, "widgets"), [`${TRUST}/widgets/main.json.lock`]: ["writer"] });
    let released = false;
    setTimeout(() => {
      p.removeFile(marker);
      released = true;
    }, 120);
    const result = await runOrgMove(p, { from: `${MS}/orgs/widgets`, to: `${MS}/orgs/acme`, locate: async () => ({ ok: true, moved: true }) });
    expect(released).toBe(true);
    expect(result).toMatchObject({ ok: true, records: { trust: "copied" } });
  });

  test("cleanup carries a record a writer created under the old name after the copy, and drops set-aside stale folders", async () => {
    const moved = JSON.stringify({ joinedByRt: true, forgeUsername: "dev1", movedFrom: "widgets" });
    const t = trustFiles("widgets");
    const p = probes({ [`${RT}/teams/widgets.json`]: record, ...t.files }, { ...t.dirs, [TRUST]: ["widgets", "acme.stale-1"], [`${TRUST}/acme.stale-1`]: [] });
    copyOrgRecords(p, "widgets", "acme");
    p.writeFile(`${RT}/teams/acme.json`, moved);
    p.writeFile(`${TRUST}/widgets/trial.json`, JSON.stringify({ v: 1, org: "widgets", branch: "trial" }));
    p.calls.renames.length = 0;
    t.dirs[`${TRUST}/widgets`]!.push("trial.json");
    await cleanupMovedRecords(p, "acme", () => false);
    expect(JSON.parse(p.readFile(`${TRUST}/acme/trial.json`)!)).toMatchObject({ org: "acme", branch: "trial" });
    expect(p.exists(`${TRUST}/widgets/trial.json`)).toBe(false);
    expect(p.exists(`${TRUST}/acme.stale-1`)).toBe(false);
  });

  describe("on a real folder", () => {
    let home: string;
    let rt: string;
    const rec = (org: string, updatedAt: string, title: string) => JSON.stringify({ v: 1, org, branch: "main", title, updatedAt });
    const read = (org: string) => JSON.parse(readFileSync(join(rt, "trust", org, "main.json"), "utf8"));
    beforeEach(() => {
      home = realpathSync(mkdtempSync(join(tmpdir(), "rt-trust-move-")));
      rt = join(home, ".mattstack", "rt");
      mkdirSync(join(rt, "teams"), { recursive: true });
      writeFileSync(join(rt, "teams", "widgets.json"), record);
      mkdirSync(join(rt, "trust", "widgets"), { recursive: true });
      writeFileSync(join(rt, "trust", "widgets", "main.json"), rec("widgets", "2026-01-01T00:00:00.000Z", "copied"));
    });
    afterEach(() => rmSync(home, { recursive: true, force: true }));

    test("cleanup carries a record a writer under the old name changed after the copy, when it is the newer one", async () => {
      const p = realFsProbes(home);
      copyOrgRecords(p, "widgets", "acme");
      writeFileSync(join(rt, "trust", "widgets", "main.json"), rec("widgets", "2026-01-02T00:00:00.000Z", "late"));
      await cleanupMovedRecords(p, "acme", () => false);
      expect(read("acme")).toMatchObject({ org: "acme", title: "late" });
    });

    test("the copied trust folder is made durable before its rename publishes it and before cleanup removes the old one", async () => {
      const synced: { path: string; published: boolean; oldThere: boolean }[] = [];
      const acme = join(rt, "trust", "acme");
      const widgets = join(rt, "trust", "widgets");
      const p = { ...realFsProbes(home), durable: (path: string) => void synced.push({ path, published: existsSync(acme), oldThere: existsSync(widgets) }) };
      copyOrgRecords(p, "widgets", "acme");
      expect(synced.some((s) => s.path.startsWith(`${acme}.`) && !s.published)).toBe(true);
      expect(synced.some((s) => s.path === acme && s.published)).toBe(true);
      synced.length = 0;
      await cleanupMovedRecords(p, "acme", () => false);
      expect(existsSync(widgets)).toBe(false);
      expect(synced.some((s) => s.path === acme && s.oldThere)).toBe(true);
    });

    test("a save under the old name between the carry and the delete is carried, never removed with the folder", async () => {
      const base = realFsProbes(home);
      const widgets = join(rt, "trust", "widgets");
      let lists = 0;
      const p = {
        ...base,
        listDir: (dir: string) => {
          if (dir === widgets && ++lists === 2) writeFileSync(join(widgets, "main.json"), rec("widgets", "2026-01-05T00:00:00.000Z", "stale save"));
          return base.listDir(dir);
        },
      };
      copyOrgRecords(p, "widgets", "acme");
      lists = 0;
      await cleanupMovedRecords(p, "acme", () => false);
      expect(read("acme")).toMatchObject({ org: "acme", title: "stale save" });
    });

    test("a file that vanishes or a link in the new trust folder never stops cleanup's sync", async () => {
      const p = realFsProbes(home);
      copyOrgRecords(p, "widgets", "acme");
      const { symlinkSync } = await import("fs");
      symlinkSync(join(home, "gone"), join(rt, "trust", "acme", "stray-link"));
      await cleanupMovedRecords(p, "acme", () => false);
      expect(existsSync(join(rt, "trust", "widgets"))).toBe(false);
    });

    test("after its rename the copied trust folder's own entry is synced, not its whole tree again", () => {
      const calls: { path: string; entryOnly: boolean }[] = [];
      const p = { ...realFsProbes(home), durable: (path: string, o?: { entryOnly?: boolean }) => void calls.push({ path, entryOnly: o?.entryOnly === true }) };
      copyOrgRecords(p, "widgets", "acme");
      expect(calls.filter((c) => c.path === join(rt, "trust", "acme"))).toEqual([{ path: join(rt, "trust", "acme"), entryOnly: true }]);
    });

    test("the team and invite records under the new name are durable when copied and before cleanup removes the old ones", async () => {
      mkdirSync(join(rt, "invites"), { recursive: true });
      writeFileSync(join(rt, "invites", "widgets.json"), invites);
      const synced: { path: string; oldThere: boolean }[] = [];
      const p = { ...realFsProbes(home), durable: (path: string) => void synced.push({ path, oldThere: existsSync(join(rt, "teams", "widgets.json")) }) };
      copyOrgRecords(p, "widgets", "acme");
      for (const kind of ["teams", "invites"]) expect(synced.map((s) => s.path)).toContain(join(rt, kind, "acme.json"));
      synced.length = 0;
      await cleanupMovedRecords(p, "acme", () => false);
      expect(existsSync(join(rt, "teams", "widgets.json"))).toBe(false);
      for (const kind of ["teams", "invites"]) expect(synced).toContainEqual({ path: join(rt, kind, "acme.json"), oldThere: true });
    });

    test("a branch that appears under the old name after the locks were chosen keeps the old folder for the next cleanup", async () => {
      const base = realFsProbes(home);
      const widgets = join(rt, "trust", "widgets");
      let lists = 0;
      const p = {
        ...base,
        listDir: (dir: string) => {
          const names = base.listDir(dir);
          if (dir === widgets && ++lists === 2) writeFileSync(join(widgets, "preview.json"), JSON.stringify({ v: 1, org: "widgets", branch: "preview", title: "late branch", updatedAt: "2026-01-06T00:00:00.000Z" }));
          return names;
        },
      };
      copyOrgRecords(p, "widgets", "acme");
      lists = 0;
      await cleanupMovedRecords(p, "acme", () => false);
      expect(existsSync(join(widgets, "preview.json"))).toBe(true);
      await cleanupMovedRecords(base, "acme", () => false);
      expect(JSON.parse(readFileSync(join(rt, "trust", "acme", "preview.json"), "utf8"))).toMatchObject({ org: "acme", title: "late branch" });
      expect(existsSync(widgets)).toBe(false);
    });

    test("a branch that appears under the old name while the second carry runs keeps the old folder for the next cleanup", async () => {
      const base = realFsProbes(home);
      const widgets = join(rt, "trust", "widgets");
      let reads = 0;
      const p = {
        ...base,
        readFile: (path: string) => {
          const text = base.readFile(path);
          if (path === join(widgets, "main.json") && ++reads === 2) writeFileSync(join(widgets, "preview.json"), JSON.stringify({ v: 1, org: "widgets", branch: "preview", title: "during the carry", updatedAt: "2026-01-07T00:00:00.000Z" }));
          return text;
        },
      };
      copyOrgRecords(base, "widgets", "acme");
      writeFileSync(join(widgets, "main.json"), rec("widgets", "2026-01-02T00:00:00.000Z", "late"));
      await cleanupMovedRecords(p, "acme", () => false);
      expect(existsSync(join(widgets, "preview.json"))).toBe(true);
      await cleanupMovedRecords(base, "acme", () => false);
      expect(JSON.parse(readFileSync(join(rt, "trust", "acme", "preview.json"), "utf8"))).toMatchObject({ org: "acme", title: "during the carry" });
    });

    test("cleanup keeps the new name's record when it is the newer one", async () => {
      const p = realFsProbes(home);
      copyOrgRecords(p, "widgets", "acme");
      writeFileSync(join(rt, "trust", "acme", "main.json"), rec("acme", "2026-01-03T00:00:00.000Z", "renamed"));
      writeFileSync(join(rt, "trust", "widgets", "main.json"), rec("widgets", "2026-01-02T00:00:00.000Z", "late"));
      await cleanupMovedRecords(p, "acme", () => false);
      expect(read("acme")).toMatchObject({ org: "acme", title: "renamed" });
    });

    test("cleanup stops, keeping the old folder and the tie, when an old-name record cannot be read", async () => {
      const p = realFsProbes(home);
      copyOrgRecords(p, "widgets", "acme");
      const late = join(rt, "trust", "widgets", "main.json");
      writeFileSync(late, rec("widgets", "2026-01-02T00:00:00.000Z", "late"));
      chmodSync(late, 0o000);
      try {
        expect(await cleanupMovedRecords(p, "acme", () => false)).toEqual([]);
        expect(existsSync(late)).toBe(true);
        expect(existsSync(join(rt, "teams", "widgets.json"))).toBe(true);
        expect(readTeamLocal(p, "acme").movedFrom).toBe("widgets");
      } finally {
        chmodSync(late, 0o600);
      }
    });

    test("the moved trust folder and its copies are this user's alone (0700)", async () => {
      const p = realFsProbes(home);
      const copy = join(rt, "trust", "widgets", "copies", "main", "org", HASH, "mattstack");
      mkdirSync(copy, { recursive: true });
      writeFileSync(join(copy, "f.json"), "{}");
      copyOrgRecords(p, "widgets", "acme");
      const { statSync } = await import("fs");
      for (const dir of [join(rt, "trust", "acme"), join(rt, "trust", "acme", "copies"), join(rt, "trust", "acme", "copies", "main", "org", HASH)]) expect([dir, statSync(dir).mode & 0o777]).toEqual([dir, 0o700]);
    });

    test("a copy folder the move cannot list stops the copy instead of publishing it empty", () => {
      const p = realFsProbes(home);
      const hashDir = join(rt, "trust", "widgets", "copies", "main", "org", HASH);
      mkdirSync(hashDir, { recursive: true });
      writeFileSync(join(hashDir, "f.json"), "{}");
      const list = p.listDir.bind(p);
      p.listDir = (path: string) => {
        if (path === hashDir) throw new Error("EIO: cannot list");
        return list(path);
      };
      expect(() => copyOrgRecords(p, "widgets", "acme")).toThrow("EIO");
      expect(existsSync(join(rt, "trust", "acme"))).toBe(false);
    });

    test("cleanup stops when the old trust folder cannot be listed, or a destination record is locked by a live writer", async () => {
      const p = realFsProbes(home);
      copyOrgRecords(p, "widgets", "acme");
      const oldTrust = join(rt, "trust", "widgets");
      const list = p.listDir.bind(p);
      p.listDir = (path: string) => {
        if (path === oldTrust) throw new Error("EIO: cannot list");
        return list(path);
      };
      expect(await cleanupMovedRecords(p, "acme", () => false)).toEqual([]);
      expect(existsSync(oldTrust)).toBe(true);
      p.listDir = list;
      writeFileSync(join(oldTrust, "main.json"), rec("widgets", "2026-01-02T00:00:00.000Z", "late"));
      mkdirSync(join(rt, "trust", "acme", "main.json.lock"), { recursive: true });
      writeFileSync(join(rt, "trust", "acme", "main.json.lock", "writer"), `${Date.now()} ${process.pid}-writer`);
      expect(await cleanupMovedRecords(p, "acme", () => false, { tries: 1, waitMs: 1 })).toEqual([]);
      expect(existsSync(oldTrust)).toBe(true);
      expect(read("acme")).toMatchObject({ title: "copied" });
    });

    test("a record for a branch named like a temp file (release.tmp-preview) is moved", () => {
      const p = realFsProbes(home);
      writeFileSync(join(rt, "trust", "widgets", "release.tmp-preview.json"), JSON.stringify({ v: 1, org: "widgets", branch: "release.tmp-preview" }));
      copyOrgRecords(p, "widgets", "acme");
      expect(JSON.parse(readFileSync(join(rt, "trust", "acme", "release.tmp-preview.json"), "utf8")).org).toBe("acme");
    });

    test("a destination record the carry cannot read keeps both records and the tie", async () => {
      const p = realFsProbes(home);
      copyOrgRecords(p, "widgets", "acme");
      writeFileSync(join(rt, "trust", "widgets", "main.json"), rec("widgets", "2026-01-02T00:00:00.000Z", "late"));
      const dest = join(rt, "trust", "acme", "main.json");
      const readFile = p.readFile.bind(p);
      p.readFile = (path: string) => (path === dest ? null : readFile(path));
      expect(await cleanupMovedRecords(p, "acme", () => false, { tries: 1, waitMs: 1 })).toEqual([]);
      p.readFile = readFile;
      expect(read("acme")).toMatchObject({ title: "copied" });
      expect(existsSync(join(rt, "trust", "widgets", "main.json"))).toBe(true);
    });

    test("an old trust folder the removal leaves behind keeps the records and the tie for a retry", async () => {
      const p = realFsProbes(home);
      copyOrgRecords(p, "widgets", "acme");
      const oldTrust = join(rt, "trust", "widgets");
      const remove = p.removeDir.bind(p);
      p.removeDir = (path: string) => {
        if (path !== oldTrust) remove(path);
      };
      expect(await cleanupMovedRecords(p, "acme", () => false, { tries: 1, waitMs: 1 })).toEqual([]);
      expect(existsSync(join(rt, "teams", "widgets.json"))).toBe(true);
      expect(readTeamLocal(p, "acme").movedFrom).toBe("widgets");
    });

    test("cleanup never removes the old folder while an old-name writer holds a record's lock", async () => {
      const p = realFsProbes(home);
      copyOrgRecords(p, "widgets", "acme");
      const lock = join(rt, "trust", "widgets", "main.json.lock");
      mkdirSync(lock, { recursive: true });
      writeFileSync(join(lock, "writer"), `${Date.now()} ${process.pid}-writer`);
      expect(await cleanupMovedRecords(p, "acme", () => false, { tries: 1, waitMs: 1 })).toEqual([]);
      expect(existsSync(join(lock, "writer"))).toBe(true);
    });

    test("a late record's copies are carried from the copies folder", async () => {
      const p = realFsProbes(home);
      copyOrgRecords(p, "widgets", "acme");
      const copy = join(rt, "trust", "widgets", "copies", "trial", "org", HASH, "mattstack", "org");
      mkdirSync(copy, { recursive: true });
      writeFileSync(join(copy, "settings.org.jsonc"), "{}");
      writeFileSync(join(rt, "trust", "widgets", "trial.json"), JSON.stringify({ v: 1, org: "widgets", branch: "trial" }));
      await cleanupMovedRecords(p, "acme", () => false);
      expect(existsSync(join(rt, "trust", "acme", "copies", "trial", "org", HASH, "mattstack", "org", "settings.org.jsonc"))).toBe(true);
    });

    test("a pack file named like a lock or a staging file inside a copy is carried as accepted", () => {
      const p = realFsProbes(home);
      const files = join(rt, "trust", "widgets", "copies", "main", "team-widgets", HASH, "mattstack", "teams", "widgets", "plugin", "scripts");
      mkdirSync(files, { recursive: true });
      writeFileSync(join(files, "release.lock"), "x");
      writeFileSync(join(files, "notes.tmp-1"), "y");
      mkdirSync(join(rt, "trust", "widgets", "main.json.lock"));
      copyOrgRecords(p, "widgets", "acme");
      const moved = join(rt, "trust", "acme", "copies", "main", "team-widgets", HASH, "mattstack", "teams", "widgets", "plugin", "scripts");
      expect(existsSync(join(moved, "release.lock"))).toBe(true);
      expect(existsSync(join(moved, "notes.tmp-1"))).toBe(true);
      expect(existsSync(join(rt, "trust", "acme", "main.json.lock"))).toBe(false);
    });
  });

  test("a late record is carried even when the new name has no trust folder yet", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "rt-trust-late-")));
    try {
      const p = realFsProbes(home);
      const rt = join(home, ".mattstack", "rt");
      mkdirSync(join(rt, "teams"), { recursive: true });
      mkdirSync(join(rt, "trust", "widgets"), { recursive: true });
      writeFileSync(join(rt, "teams", "acme.json"), JSON.stringify({ joinedByRt: true, forgeUsername: "dev1", movedFrom: "widgets" }));
      writeFileSync(join(rt, "trust", "widgets", "main.json"), trustRecord("widgets"));
      await cleanupMovedRecords(p, "acme", () => false);
      expect(JSON.parse(readFileSync(join(rt, "trust", "acme", "main.json"), "utf8")).org).toBe("acme");
      expect(existsSync(join(rt, "trust", "widgets"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("the move never takes over a trust lock a live writer holds", async () => {
    const t = trustFiles("widgets");
    const marker = `${TRUST}/widgets/main.json.lock/writer`;
    const live = probes({ [`${RT}/teams/widgets.json`]: record, ...t.files, [marker]: `${Date.now()} ${process.pid}-writer` }, { ...t.dirs, ...dirsFor(`${MS}/orgs`, "widgets"), [`${TRUST}/widgets/main.json.lock`]: ["writer"] });
    const result = await runOrgMove(live, { from: `${MS}/orgs/widgets`, to: `${MS}/orgs/acme`, locate: async () => ({ ok: true, moved: true }), lockWait: { tries: 1, waitMs: 1 } });
    expect(result).toMatchObject({ ok: false, stage: "records" });
    expect(live.readFile(marker)).toContain(`${process.pid}-writer`);
  });

  test("the move never takes over a trust lock whose marker it cannot read", async () => {
    const t = trustFiles("widgets");
    const lock = `${TRUST}/widgets/main.json.lock`;
    const unreadable = probes({ [`${RT}/teams/widgets.json`]: record, ...t.files }, { ...t.dirs, ...dirsFor(`${MS}/orgs`, "widgets"), [lock]: ["odd"], [`${lock}/odd`]: [] });
    const result = await runOrgMove(unreadable, { from: `${MS}/orgs/widgets`, to: `${MS}/orgs/acme`, locate: async () => ({ ok: true, moved: true }), lockWait: { tries: 1, waitMs: 1 } });
    expect(result).toMatchObject({ ok: false, stage: "records" });
    expect(unreadable.exists(`${lock}/odd`)).toBe(true);
  });

  test("the move announces itself with a whole marker, and a lock folder it cannot list stops the records stage", async () => {
    const t = trustFiles("widgets");
    const ok = probes({ [`${RT}/teams/widgets.json`]: record, ...t.files }, { ...t.dirs, ...dirsFor(`${MS}/orgs`, "widgets") });
    await runOrgMove(ok, { from: `${MS}/orgs/widgets`, to: `${MS}/orgs/acme`, locate: async () => ({ ok: true, moved: true }) });
    expect(ok.calls.renames.some(([from, to]) => from.startsWith(`${TRUST}/widgets/main.json.lock/.tmp-`) && to.startsWith(`${TRUST}/widgets/main.json.lock/${process.pid}-`))).toBe(true);
    const stuck = probes({ [`${RT}/teams/widgets.json`]: record, ...t.files }, { ...t.dirs, ...dirsFor(`${MS}/orgs`, "widgets") });
    const list = stuck.listDir.bind(stuck);
    stuck.listDir = (path: string) => {
      if (path === `${TRUST}/widgets/main.json.lock`) throw new Error("EIO: cannot list");
      return list(path);
    };
    const result = await runOrgMove(stuck, { from: `${MS}/orgs/widgets`, to: `${MS}/orgs/acme`, locate: async () => ({ ok: true, moved: true }), lockWait: { tries: 1, waitMs: 1 } });
    expect(result).toMatchObject({ ok: false, stage: "records" });
    expect(stuck.exists(`${TRUST}/acme/main.json`)).toBe(false);
  });

  test("a move whose folder already has its name takes no trust lock", async () => {
    const t = trustFiles("acme");
    t.dirs[`${TRUST}/acme`]!.push("main.json.lock");
    t.dirs[`${TRUST}/acme/main.json.lock`] = [];
    const p = probes({ [`${RT}/teams/acme.json`]: record, ...t.files }, { ...t.dirs, ...dirsFor(`${MS}/orgs`, "acme") });
    const started = Date.now();
    const result = await runOrgMove(p, { from: `${MS}/orgs/acme`, to: `${MS}/orgs/acme`, locate: async () => ({ ok: true, moved: false }) });
    expect(result.ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(p.exists(`${TRUST}/acme/main.json.lock`)).toBe(true);
  });

  test("an interrupted move leaves the old trust folder intact and the new record readable", async () => {
    const t = trustFiles("widgets");
    const p = probes({ [`${RT}/teams/widgets.json`]: record, ...t.files }, { ...t.dirs, ...dirsFor(`${MS}/orgs`, "widgets") });
    const locate: LocateFn = async () => ({ ok: false, error: "identity-mismatch: x" });
    const result = await runOrgMove(p, { from: `${MS}/orgs/widgets`, to: `${MS}/orgs/acme`, locate });
    expect(result).toMatchObject({ ok: false, stage: "index", records: { trust: "copied" } });
    expect(p.readFile(`${TRUST}/widgets/main.json`)).toBe(trustRecord("widgets"));
    expect(JSON.parse(p.readFile(`${TRUST}/acme/main.json`)!).org).toBe("acme");
  });
});

describe("cleanupMovedRecords", () => {
  const moved = JSON.stringify({ joinedByRt: true, forgeUsername: "dev1", movedFrom: "widgets" });
  test("removes the records movedFrom names when no folder of that name exists, then clears movedFrom", async () => {
    const p = probes({ [`${RT}/teams/widgets.json`]: record, [`${RT}/teams/acme.json`]: moved, [`${RT}/invites/widgets.json`]: invites });
    expect(await cleanupMovedRecords(p, "acme", () => false)).toEqual([`${RT}/teams/widgets.json`, `${RT}/invites/widgets.json`]);
    expect(p.exists(`${RT}/teams/widgets.json`)).toBe(false);
    expect(readTeamLocal(p, "acme")).toEqual({ createdByRt: false, joinedByRt: true, rtMayManageMembership: false, forgeUsername: "dev1" });
  });
  test("leaves the old records while a folder of that name still exists", async () => {
    const p = probes({ [`${RT}/teams/widgets.json`]: record, [`${RT}/teams/acme.json`]: moved });
    expect(await cleanupMovedRecords(p, "acme", (name) => name === "widgets")).toEqual([]);
    expect(p.exists(`${RT}/teams/widgets.json`)).toBe(true);
    expect(readTeamLocal(p, "acme").movedFrom).toBe("widgets");
  });
  test("a movedFrom on the invites record alone is honoured, and no team record is created", async () => {
    const p = probes({ [`${RT}/invites/widgets.json`]: invites, [`${RT}/invites/acme.json`]: JSON.stringify({ ...JSON.parse(invites), movedFrom: "widgets" }) });
    expect(await cleanupMovedRecords(p, "acme", () => false)).toEqual([`${RT}/invites/widgets.json`]);
    expect(p.exists(`${RT}/invites/widgets.json`)).toBe(false);
    expect(readInviteMovedFrom(p, "acme")).toBeUndefined();
    expect(Object.keys(readInviteRecords(p, "acme"))).toEqual(["dev2"]);
    expect(p.exists(`${RT}/teams/acme.json`)).toBe(false);
  });
  test("a movedFrom on both records is cleared from both", async () => {
    const moved = JSON.stringify({ joinedByRt: true, forgeUsername: "dev1", movedFrom: "widgets" });
    const p = probes({ [`${RT}/teams/acme.json`]: moved, [`${RT}/invites/acme.json`]: JSON.stringify({ ...JSON.parse(invites), movedFrom: "widgets" }) });
    await cleanupMovedRecords(p, "acme", () => false);
    expect(readTeamLocal(p, "acme").movedFrom).toBeUndefined();
    expect(readInviteMovedFrom(p, "acme")).toBeUndefined();
  });
  test("a record with no folder and no movedFrom is left alone", async () => {
    const p = probes({ [`${RT}/teams/widgets.json`]: record, [`${RT}/teams/acme.json`]: record });
    expect(await cleanupMovedRecords(p, "acme", () => false)).toEqual([]);
    expect(p.exists(`${RT}/teams/widgets.json`)).toBe(true);
  });
});

describe("classifyLocate", () => {
  test("nothing-lost and old-path-exists are done; identity-mismatch fails", () => {
    expect(classifyLocate("nothing-lost: rt never registered it")).toBe("done");
    expect(classifyLocate("old-path-exists: acme/org is still at ~/src/org, so this folder is a second copy, not a move")).toBe("done");
    expect(classifyLocate("identity-mismatch: another repo")).toBe("failed");
    expect(classifyLocate("locate failed")).toBe("failed");
  });
});

describe("runOrgMove", () => {
  const from = `${MS}/teams/widgets`;
  const to = `${MS}/orgs/acme`;
  const locateOk: LocateFn = async () => ({ ok: true, moved: true });

  test("copies records, moves the folder, relocates, then removes the old records, in that order", async () => {
    const order: string[] = [];
    const p = probes({ [`${RT}/teams/widgets.json`]: record, [`${from}/.git/config`]: "[core]\n" }, dirsFor(`${MS}/teams`, "widgets"));
    const rename = p.rename.bind(p);
    p.rename = (a, b) => { if (a === from) order.push("folder"); rename(a, b); };
    const locate: LocateFn = async (newPath) => { order.push(`index:${newPath}`); expect(readTeamLocal(p, "acme").movedFrom).toBe("widgets"); return { ok: true, moved: true }; };
    const result = await runOrgMove(p, { from, to, locate });
    expect(result).toMatchObject({ ok: true, from, to, records: { teams: "copied", invites: "none" }, folderMoved: true, index: "moved", removed: [`${RT}/teams/widgets.json`] });
    expect(order).toEqual(["folder", `index:${to}`]);
    expect(p.calls.renames).toContainEqual([from, to]);
    expect(p.exists(`${RT}/teams/widgets.json`)).toBe(false);
    expect(readTeamLocal(p, "acme").movedFrom).toBeUndefined();
  });
  test("creates the orgs root before the move", async () => {
    const p = fakeProbes({ home: HOME, files: { [`${from}/.git/config`]: "[core]\n" }, dirs: { [MS]: ["rt", "teams"], [RT]: ["teams"], [`${RT}/teams`]: [], ...dirsFor(`${MS}/teams`, "widgets") } });
    await runOrgMove(p, { from, to, locate: locateOk });
    expect(p.exists(`${MS}/orgs`)).toBe(true);
    expect(p.calls.renames).toContainEqual([from, to]);
  });
  test("a failed relocation keeps the old records and reports the stage", async () => {
    const p = probes({ [`${RT}/teams/widgets.json`]: record, [`${from}/.git/config`]: "[core]\n" }, dirsFor(`${MS}/teams`, "widgets"));
    const result = await runOrgMove(p, { from, to, locate: async () => ({ ok: false, error: "identity-mismatch: another repo sits there" }) });
    expect(result).toMatchObject({ ok: false, stage: "index", index: "failed", folderMoved: true, removed: [] });
    expect(result.error).toContain("identity-mismatch");
    expect(p.exists(`${RT}/teams/widgets.json`)).toBe(true);
    expect(readTeamLocal(p, "acme").movedFrom).toBe("widgets");
  });
  test("a relocation that throws reports the index stage with the folder already moved", async () => {
    const p = probes({ [`${RT}/teams/widgets.json`]: record, [`${from}/.git/config`]: "[core]\n" }, dirsFor(`${MS}/teams`, "widgets"));
    const result = await runOrgMove(p, { from, to, locate: async () => { throw new Error("daemon went away"); } });
    expect(result).toMatchObject({ ok: false, stage: "index", index: "failed", folderMoved: true, error: "daemon went away", removed: [] });
    expect(p.exists(`${RT}/teams/widgets.json`)).toBe(true);
  });
  test("a nothing-lost relocation counts as done", async () => {
    const p = probes({ [`${from}/.git/config`]: "[core]\n" }, dirsFor(`${MS}/teams`, "widgets"));
    const result = await runOrgMove(p, { from, to, locate: async () => ({ ok: false, error: "nothing-lost: rt never registered it" }) });
    expect(result).toMatchObject({ ok: true, index: "already" });
  });
  test("a repo index row held by another checkout that still exists counts as done, and the old records are removed", async () => {
    const p = probes({ [`${RT}/teams/widgets.json`]: record, [`${from}/.git/config`]: "[core]\n" }, dirsFor(`${MS}/teams`, "widgets"));
    const result = await runOrgMove(p, { from, to, locate: async () => ({ ok: false, error: "old-path-exists: acme/org is still at ~/src/org, so this folder is a second copy, not a move" }) });
    expect(result).toMatchObject({ ok: true, folderMoved: true, index: "already", removed: [`${RT}/teams/widgets.json`] });
  });
  test("a folder already at its target is not renamed again and only the other pieces run", async () => {
    const p = probes({ [`${RT}/teams/widgets.json`]: record, [`${to}/.git/config`]: "[core]\n" }, dirsFor(`${MS}/orgs`, "acme"));
    const result = await runOrgMove(p, { from: `${MS}/orgs/widgets`, to, locate: locateOk });
    expect(result).toMatchObject({ ok: true, folderMoved: false, records: { teams: "copied", invites: "none" }, removed: [`${RT}/teams/widgets.json`] });
    expect(p.calls.renames.find(([a]) => a === `${MS}/orgs/widgets`)).toBeUndefined();
  });
  test("refuses to rename over a target that exists while the source is still there", async () => {
    const p = probes({ [`${from}/.git/config`]: "[core]\n", [`${to}/.git/config`]: "[core]\n" }, { ...dirsFor(`${MS}/teams`, "widgets"), ...dirsFor(`${MS}/orgs`, "acme") });
    const result = await runOrgMove(p, { from, to, locate: locateOk });
    expect(result).toMatchObject({ ok: false, stage: "folder" });
    expect(p.calls.renames).toEqual([]);
  });
});
