import { describe, expect, test } from "bun:test";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

const WALK = join(import.meta.dir, "..", "..", "walkthrough.sh");
const RUN_MS = 90_000;

type Screens = "hang" | "drop" | "dropok";

interface World {
  root: string;
  art: string;
  calls: string;
  marker: string;
  args: string[];
  env: Record<string, string>;
}

// A host with no VM: tart, ssh, sshpass, gh and glab are stubs that answer
// from files under root and append every call to root/calls. The guest driver
// either hangs (a child sleeping on a marker duration, so a leak is findable)
// or exits 255 the way ssh does when its keepalives give up. `tart run` notes
// any signal it receives: under a real terminal that stops the guest.
function world(opts: {
  screens: Screens;
  ghDelete?: "ok" | "refuse";
  forge?: "github" | "gitlab";
  cloneFails?: boolean;
  slowCreate?: boolean;
  scenario?: "create" | "join";
  mint?: "ok" | "fails";
  /** created: absent at preflight, there by teardown. */
  view?: "created" | "exists" | "missing" | "error" | "teardownError";
  env?: Record<string, string>;
}): World {
  const root = mkdtempSync(join(tmpdir(), "walkthrough-"));
  const bin = join(root, "bin");
  const art = join(root, "art");
  const calls = join(root, "calls");
  const marker = String(3000 + Math.floor(Math.random() * 999));
  for (const d of [bin, art, join(root, "home"), join(root, "tart"), join(root, "tmp")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(root, "key"), "private");
  writeFileSync(join(root, "key.pub"), "ssh-ed25519 AAAA test");
  writeFileSync(join(root, "x.dmg"), "");
  writeFileSync(join(root, "screens"), opts.screens);
  writeFileSync(join(root, "gh-delete"), opts.ghDelete ?? "ok");
  if (opts.cloneFails) writeFileSync(join(root, "clone-fails"), "");
  if (opts.slowCreate) writeFileSync(join(root, "slow-create"), "");
  writeFileSync(join(root, "view"), opts.view ?? "created");
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/bash\nROOT="${root}"\n${body}`);
    chmodSync(join(bin, name), 0o755);
  };
  stub("tart", `echo "tart $*" >> "$ROOT/calls"
S="$ROOT/tart"
case "$1" in
  list) echo "Source Name Disk Size State"; echo "local mattstack-golden-26 50 20 stopped"
        for f in "$S"/vm-*; do [ -e "$f" ] && echo "local \${f##*/vm-} 50 20 running"; done; true;;
  clone) [ -e "$ROOT/clone-fails" ] && exit 1; : > "$S/vm-$3";;
  run) trap 'echo "tart run signalled" >> "$ROOT/calls"; exit 1' INT TERM HUP
       while [ -e "$S/vm-$2" ] && [ ! -e "$S/stopped-$2" ]; do sleep 0.2; done;;
  ip) echo 127.0.0.1;;
  stop) : > "$S/stopped-$2";;
  delete) rm -f "$S/vm-$2";;
esac
`);
  stub("ssh", `echo "ssh $*" >> "$ROOT/calls"
for a; do last="$a"; done
case "$last" in
  *drive-setup.sh*)
    printf '%s\\n' "19:36:56 clicked setup.fast.path.card.join" "19:37:13 filled setup.fast.row.forge.token.field" >> "$VM_RUN_DIR/logs/drive.log"
    case "$(cat "$ROOT/screens")" in
      hang) sleep ${marker} & echo $! > "$ROOT/driver.pid"; wait;;
      drop) echo "Timeout, server 127.0.0.1 not responding." >&2; exit 255;;
      dropok) echo 0 > "$VM_RUN_DIR/logs/screens.rc"; echo "Timeout, server 127.0.0.1 not responding." >&2; exit 255;;
    esac;;
esac
exit 0
`);
  stub("sshpass", `echo "sshpass $*" >> "$ROOT/calls"\nexit 0\n`);
  stub("hdiutil", "exit 1\n");
  stub("gh", `echo "gh $*" >> "$ROOT/calls"
case "$1 $2" in
  "repo create") : > "$ROOT/creating"; [ -e "$ROOT/slow-create" ] && sleep 1.5;;
  "repo view")
    n=$(cat "$ROOT/views" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$ROOT/views"
    missing() { echo "GraphQL: Could not resolve to a Repository with the name '$3'. (repository)" >&2; exit 1; }
    case "$(cat "$ROOT/view")" in
      exists) ;;
      missing) missing "$@" ;;
      error) echo "HTTP 401: Bad credentials (https://api.github.com/graphql)" >&2; exit 1 ;;
      teardownError) [ "$n" -eq 1 ] && missing "$@"; echo "error connecting to api.github.com" >&2; exit 1 ;;
      *) [ "$n" -eq 1 ] && missing "$@" ;;
    esac;;
  "repo delete") [ "$(cat "$ROOT/gh-delete")" = ok ] || { echo "HTTP 403: Must have admin rights to Repository." >&2; exit 1; };;
  "api user") echo vmtest-joiner;;
esac
exit 0
`);
  stub("glab", `echo "glab $*" >> "$ROOT/calls"
[ "$1 $2" = "api user" ] && echo '{"username":"vmtest-joiner"}'
if [ "$1 $2" = "repo view" ]; then
  n=$(cat "$ROOT/glab-views" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$ROOT/glab-views"
  [ "$n" -eq 1 ] && { echo "ERROR: 404 Not Found" >&2; exit 1; }
fi
exit 0
`);
  // The host mint's rt runs under env -i, so it finds ROOT only through the
  // path baked into it here.
  stub("rt-mint", `echo "rt-mint $* HOME=$HOME" >> "$ROOT/calls"
case "$1 $2" in
  "team create")
    mkdir -p "$HOME/.mattstack/orgs/vmtest" && /usr/bin/git -C "$HOME/.mattstack/orgs/vmtest" init -q
    echo '{"contract":1}';;
  "settings set")
    printf '%s\\n' "$4" > "$HOME/.mattstack/orgs/vmtest/tracking.json"
    echo '{"contract":1}';;
  "team invite")
    [ "${opts.mint ?? "ok"}" = fails ] && { echo '{"error":{"code":"relay-down","message":"the invite relay answered 503"}}'; exit 2; }
    echo '{"contract":1,"code":"VMTEST-CODE","forgeAccess":"skipped"}';;
  *) echo '{"contract":1}';;
esac
`);
  const forge = opts.forge ?? "github";
  const scenario = opts.scenario ?? "create";
  return {
    root, art, calls, marker,
    args: ["--ver", "26", "--dmg", join(root, "x.dmg"), "--scenario", scenario, "--no-graphics", "--forge", forge,
      ...(scenario === "join" ? ["--fresh-team-repo", "--mint-rt", join(bin, "rt-mint")] : [])],
    env: {
      HOME: join(root, "home"),
      TMPDIR: join(root, "tmp"),
      // walkthrough.sh reads the brand with bun.
      PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
      VM_ARTIFACTS: art,
      VM_SSH_KEY: join(root, "key"),
      MATTSTACK_VMTEST_PAT: "test-token",
      MATTSTACK_VMTEST_GITLAB_GROUP: "vmtest-group",
      ...(scenario === "join" && forge === "github" ? { MATTSTACK_VMTEST_TRACK_REPO: "github.com/acme/widgets" } : {}),
      // A dropped screens ssh waits for the guest's own exit code until the
      // phase deadline; the stub guest never reports one.
      VM_PHASE_LIMIT_SCREENS: "3",
      ...opts.env,
    },
  };
}

interface Phase { phase: string; status: string; reason: string; seconds: number }

function runDir(w: World): string {
  const runs = readdirSync(w.art);
  const [run] = runs;
  if (runs.length !== 1 || !run) throw new Error(`expected one run dir, got ${runs.join(", ")}`);
  return join(w.art, run);
}
const ledger = (w: World): Phase[] =>
  readFileSync(join(runDir(w), "phases.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const phase = (w: World, name: string) => ledger(w).find((p) => p.phase === name);
const calls = (w: World) => (existsSync(w.calls) ? readFileSync(w.calls, "utf8") : "");
const leftoverGuests = (w: World) => readdirSync(join(w.root, "tart")).filter((f) => f.startsWith("vm-mattstack-run-"));
const driverAlive = (w: World) => Bun.spawnSync(["pgrep", "-f", `sleep ${w.marker}`]).exitCode === 0;

interface WalkOpts {
  signal?: "SIGTERM" | "SIGINT";
  // driver: once the screens driver hangs; creating: once the repo create starts.
  when?: "driver" | "creating";
  // The whole process group, as a terminal's Ctrl-C does, or only bash's pid.
  group?: boolean;
  // The output reader dies first, as `| tee` does under the same Ctrl-C.
  deadReader?: boolean;
}

async function walk(w: World, o: WalkOpts = {}): Promise<{ code: number; out: string; ms: number }> {
  const started = Date.now();
  const pidFile = join(w.root, "walk.pid");
  // A job-control wrapper makes walkthrough.sh lead its own process group, as
  // a terminal would, so a signal can reach the group without reaching bun.
  // The wrapper's own job notices go nowhere: the dead-reader case must see
  // walkthrough.sh's exit, not the wrapper's SIGPIPE.
  const argv = ["/bin/bash", "-c", 'set -m; /bin/bash "$@" & echo $! > "$0"; exec 2>/dev/null; wait $!', pidFile, WALK, ...w.args];
  let reader: ReturnType<typeof Bun.spawn> | undefined;
  let fd: number | undefined;
  if (o.deadReader) {
    const fifo = join(w.root, "out.fifo");
    Bun.spawnSync(["mkfifo", fifo]);
    reader = Bun.spawn(["cat", fifo], { stdout: "ignore" });
    fd = openSync(fifo, "w");
  }
  const p = Bun.spawn(argv, { env: w.env, stdout: fd ?? "pipe", stderr: fd ?? "pipe" });
  if (fd !== undefined) closeSync(fd);
  if (o.signal) {
    const mark = join(w.root, o.when === "creating" ? "creating" : "driver.pid");
    while (!(existsSync(mark) && existsSync(pidFile)) && Date.now() - started < 30_000) await Bun.sleep(50);
    if (reader) {
      reader.kill("SIGKILL");
      await reader.exited;
    }
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    process.kill(o.group ? -pid : pid, o.signal);
  }
  const code = await p.exited;
  const out = fd === undefined ? (await new Response(p.stdout as ReadableStream).text()) + (await new Response(p.stderr as ReadableStream).text()) : "";
  return { code, out, ms: Date.now() - started };
}

function expectTornDown(w: World) {
  const teardown = phase(w, "teardown");
  expect(teardown?.status).toBe("pass");
  expect(calls(w)).toMatch(/tart stop mattstack-run-26-\d{6}-\d+/);
  expect(calls(w)).toMatch(/tart delete mattstack-run-26-\d{6}-\d+/);
  expect(calls(w)).not.toContain("tart run signalled");
  expect(leftoverGuests(w)).toEqual([]);
  expect(driverAlive(w)).toBe(false);
}

describe("walkthrough.sh ends a cut phase and still tears down", () => {
  test("a screens phase past its limit fails with the phase, elapsed time and the driver's last lines", async () => {
    const w = world({ screens: "hang", env: { VM_PHASE_LIMIT_SCREENS: "2" } });
    const { code, out, ms } = await walk(w);
    expect(code).toBe(1);
    expect(ms).toBeLessThan(60_000);
    const screens = phase(w, "screens");
    expect(screens?.status).toBe("fail");
    expect(screens?.reason).toMatch(/^screens timed out after \d+s \(limit 2s\); last lines of logs\/drive\.log: .*filled setup\.fast\.row\.forge\.token\.field$/);
    expect(readFileSync(join(runDir(w), "report.md"), "utf8")).toContain("screens timed out after");
    expectTornDown(w);
    expect(calls(w)).toMatch(/gh repo delete mattstack-vmtest\/mattstack-team-vmtest-\d{8}-\d{6} --yes/);
    expect(out).toContain("1 failed");
  }, RUN_MS);

  test("a dropped ssh session fails the phase as a drop, not a driver verdict", async () => {
    const w = world({ screens: "drop" });
    const { code } = await walk(w);
    expect(code).toBe(1);
    const screens = phase(w, "screens");
    expect(screens?.status).toBe("fail");
    expect(screens?.reason).toMatch(/^ssh to the guest failed or dropped after \d+s in screens \(exit 255\); last lines of logs\/drive\.log: /);
    expectTornDown(w);
    expect(calls(w)).toContain("gh repo delete mattstack-vmtest/mattstack-team-vmtest-");
  }, RUN_MS);

  test("a dropped ssh whose guest script still finishes passes the phase", async () => {
    const w = world({ screens: "dropok", env: { VM_PHASE_LIMIT_SCREENS: "30" } });
    await walk(w);
    expect(phase(w, "screens")?.status).toBe("pass");
    expectTornDown(w);
  }, RUN_MS);

  test("every guest ssh, keyed or password, carries keepalives", async () => {
    const w = world({ screens: "drop" });
    await walk(w);
    const sshCalls = calls(w).split("\n").filter((l) => /^(ssh|sshpass) /.test(l));
    expect(sshCalls.length).toBeGreaterThan(5);
    for (const l of sshCalls) {
      expect(l).toContain("-o ServerAliveInterval=10");
      expect(l).toContain("-o ServerAliveCountMax=3");
    }
  }, RUN_MS);

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    test(`${signal} to the process group mid-screens ledgers the phase and runs teardown`, async () => {
      const w = world({ screens: "hang" });
      const { code, out, ms } = await walk(w, { signal, group: true });
      expect(code).toBe(1);
      expect(ms).toBeLessThan(60_000);
      // The trap fires inside a call redirected to screens.log; the operator
      // must still see the teardown, not find it in a phase log.
      expect(out).toContain(`caught ${signal}; tearing down`);
      expect(out).toContain("1 failed");
      expect(phase(w, "screens")?.reason).toMatch(new RegExp(`^interrupted by ${signal} after \\d+s$`));
      expect(phase(w, "assert")).toBeUndefined();
      expectTornDown(w);
      expect(calls(w)).toContain("gh repo delete mattstack-vmtest/mattstack-team-vmtest-");
    }, RUN_MS);
  }

  test("a signal after the output reader died still tears down, logging to teardown.log", async () => {
    const w = world({ screens: "hang" });
    const { code, ms } = await walk(w, { signal: "SIGTERM", group: true, deadReader: true });
    expect(code).toBe(1);
    expect(ms).toBeLessThan(60_000);
    expect(phase(w, "screens")?.reason).toMatch(/^interrupted by SIGTERM after \d+s$/);
    expectTornDown(w);
    expect(calls(w)).toContain("gh repo delete mattstack-vmtest/mattstack-team-vmtest-");
    expect(readFileSync(join(runDir(w), "logs", "teardown.log"), "utf8")).toContain("caught SIGTERM; tearing down");
  }, RUN_MS);

  test("a signal while the fresh repo is being created still deletes it", async () => {
    const w = world({ screens: "drop", scenario: "join", slowCreate: true });
    const { code } = await walk(w, { signal: "SIGTERM", when: "creating" });
    expect(code).toBe(1);
    expect(phase(w, "preflight")?.reason).toMatch(/^interrupted by SIGTERM after \d+s$/);
    expect(calls(w)).toMatch(/gh repo delete mattstack-vmtest\/mattstack-vmtest-team-\S+ --yes/);
    expect(phase(w, "teardown")?.status).toBe("pass");
  }, RUN_MS);

  test("a failed clone tears down no guest but still deletes the repo", async () => {
    const w = world({ screens: "drop", cloneFails: true });
    const { code } = await walk(w);
    expect(code).toBe(1);
    expect(phase(w, "clone")?.status).toBe("fail");
    expect(calls(w)).not.toMatch(/tart (ip|stop|delete) /);
    expect(calls(w)).toContain("gh repo delete mattstack-vmtest/mattstack-team-vmtest-");
    expect(phase(w, "teardown")?.status).toBe("pass");
  }, RUN_MS);

  test("a create run mints no repo, and the guest gets a slug of its own and the repo Create team makes", async () => {
    const w = world({ screens: "drop" });
    await walk(w);
    expect(calls(w)).not.toContain("gh repo create");
    const screensCall = calls(w).split("\n").find((l) => l.includes("drive-setup.sh")) ?? "";
    expect(screensCall).toMatch(/TEAM_REMOTE='https:\/\/github\.com\/mattstack-vmtest\/mattstack-team-vmtest-\d{8}-\d{6}\.git'/);
    expect(screensCall).toMatch(/--team-slug vmtest-\d{8}-\d{6} /);
    expect(calls(w)).toMatch(/gh repo delete mattstack-vmtest\/mattstack-team-vmtest-\d{8}-\d{6} --yes/);
  }, RUN_MS);

  test("a create run cut before Create team ran notes the repo was never made, and passes teardown", async () => {
    const w = world({ screens: "drop", view: "missing" });
    await walk(w);
    expect(calls(w)).not.toContain("gh repo delete");
    const teardown = phase(w, "teardown");
    expect(teardown?.status).toBe("pass");
    expect(teardown?.reason).toMatch(/mattstack-vmtest\/mattstack-team-vmtest-\S+ was never created/);
  }, RUN_MS);

  test("a create target that already exists fails preflight, and nothing is deleted", async () => {
    const w = world({ screens: "drop", view: "exists" });
    const { code } = await walk(w);
    expect(code).toBe(1);
    expect(phase(w, "preflight")?.reason).toMatch(/^mattstack-vmtest\/mattstack-team-vmtest-\S+ already exists, so Create team would refuse it and teardown must not delete it/);
    expect(calls(w)).not.toMatch(/repo (delete|archive)/);
    expect(calls(w)).not.toMatch(/^tart clone/m);
  }, RUN_MS);

  test("a create target --team-slug points at an existing repo is never deleted", async () => {
    const w = world({ screens: "drop", view: "exists" });
    w.args.push("--team-slug", "vmtest-taken");
    await walk(w);
    expect(phase(w, "preflight")?.status).toBe("fail");
    expect(calls(w)).toContain("gh repo view mattstack-vmtest/mattstack-team-vmtest-taken");
    expect(calls(w)).not.toMatch(/repo (delete|archive)/);
  }, RUN_MS);

  test("a lookup that fails at preflight fails it, arming nothing", async () => {
    const w = world({ screens: "drop", view: "error" });
    const { code } = await walk(w);
    expect(code).toBe(1);
    expect(phase(w, "preflight")?.reason).toMatch(/^could not look up mattstack-vmtest\/mattstack-team-vmtest-\S+ \(logs\/preflight\.log\)$/);
    expect(calls(w)).not.toMatch(/repo (delete|archive)/);
  }, RUN_MS);

  test("a lookup that fails at teardown leaves the repo and fails the teardown row", async () => {
    const w = world({ screens: "drop", view: "teardownError" });
    await walk(w);
    expect(calls(w)).not.toMatch(/repo (delete|archive)/);
    const teardown = phase(w, "teardown");
    expect(teardown?.status).toBe("fail");
    expect(teardown?.reason).toMatch(/could not look up mattstack-vmtest\/mattstack-team-vmtest-\S+, so it was left alone/);
  }, RUN_MS);

  test("an ssh --team-remote names the group the same way the guest reads it", async () => {
    const w = world({ screens: "drop" });
    w.args.push("--team-remote", "git@github.com:acme-vmtest/widgets.git");
    await walk(w);
    expect(calls(w)).toMatch(/gh repo delete acme-vmtest\/mattstack-team-vmtest-\d{8}-\d{6} --yes/);
  }, RUN_MS);

  test("a --team-remote under an org that is not visibly vmtest fails preflight before any lookup", async () => {
    const w = world({ screens: "drop" });
    w.args.push("--team-remote", "git@github.com:acme/widgets.git");
    const { code } = await walk(w);
    expect(code).toBe(1);
    expect(phase(w, "preflight")?.reason).toMatch(/^acme lacks 'vmtest'; set MATTSTACK_VMTEST_ORG_CONFIRM=acme to confirm$/);
    expect(calls(w)).not.toMatch(/^gh repo/m);
  }, RUN_MS);

  test("a token that cannot delete the fresh repo archives it and says so", async () => {
    const w = world({ screens: "drop", ghDelete: "refuse" });
    await walk(w);
    expect(calls(w)).toMatch(/gh repo archive mattstack-vmtest\/mattstack-team-vmtest-\S+ --yes/);
    const teardown = phase(w, "teardown");
    expect(teardown?.status).toBe("pass");
    expect(teardown?.reason).toMatch(/archived, not deleted/);
  }, RUN_MS);

  test("a gitlab create's repo is deleted through glab", async () => {
    const w = world({ screens: "drop", forge: "gitlab" });
    await walk(w);
    expect(calls(w)).toMatch(/glab repo delete vmtest-group\/mattstack-team-vmtest-\S+ --yes/);
    expectTornDown(w);
  }, RUN_MS);

  test("--keep leaves the guest and its team repo for diagnosis", async () => {
    const w = world({ screens: "drop" });
    w.args.push("--keep");
    await walk(w);
    expect(calls(w)).not.toContain("tart delete");
    expect(calls(w)).not.toContain("gh repo delete");
    expect(phase(w, "teardown")?.reason).toContain("--keep");
    Bun.spawnSync(["pkill", "-f", `${w.root}/bin/tart run`]);
  }, RUN_MS);
});

describe("walkthrough.sh --scenario join --fresh-team-repo mints the invite on the host", () => {
  const mintHomes = (w: World) => readdirSync(join(w.root, "tmp")).filter((f) => f.startsWith("vm-mint"));

  test("the invite phase scaffolds, publishes and invites under a throwaway HOME, and the guest gets the code", async () => {
    const w = world({ screens: "drop", scenario: "join" });
    const { code } = await walk(w);
    expect(code).toBe(1);
    expect(phase(w, "preflight")?.status).toBe("pass");
    expect(phase(w, "invite")?.status).toBe("pass");
    const mintCalls = calls(w).split("\n").filter((l) => l.startsWith("rt-mint "));
    expect(mintCalls.map((l) => l.replace(/ HOME=.*$/, ""))).toEqual([
      expect.stringMatching(/^rt-mint team create vmtest --remote https:\/\/github\.com\/mattstack-vmtest\/mattstack-vmtest-team-\S+\.git --others --json$/),
      expect.stringMatching(/^rt-mint settings set mattstack\.tracking \{"repos":\{"[^"]+":\{"caches":\["branches"\]\}\}\} --scope team --team vmtest$/),
      "rt-mint team publish --team vmtest --json",
      "rt-mint team invite --handle vmtest-joiner --team vmtest --json",
    ]);
    for (const l of mintCalls) expect(l).toMatch(new RegExp(`HOME=${w.root}/tmp/vm-mint\\.`));
    expect(mintHomes(w)).toEqual([]);
    expect(readFileSync(join(runDir(w), "in", "invite-code.txt"), "utf8").trim()).toBe("VMTEST-CODE");
    const driver = calls(w).split("\n").find((l) => l.includes("drive-setup.sh join"));
    expect(driver).toContain("--invite-code-file");
    expect(driver).toContain("JOIN_HAND_WAIT_S='1800'");
    expect(driver).toContain("FB_EXTENSION_WAIT_S='300'");
    expect(phase(w, "screens")?.status).toBe("fail");
    expectTornDown(w);
    expect(calls(w)).toMatch(/gh repo delete mattstack-vmtest\/mattstack-vmtest-team-\S+ --yes/);
  }, RUN_MS);

  test("the guest's waits come from the host's environment", async () => {
    const w = world({ screens: "drop", scenario: "join", env: { JOIN_HAND_WAIT_S: "42", FB_EXTENSION_WAIT_S: "7" } });
    await walk(w);
    const driver = calls(w).split("\n").find((l) => l.includes("drive-setup.sh join"));
    expect(driver).toContain("JOIN_HAND_WAIT_S='42'");
    expect(driver).toContain("FB_EXTENSION_WAIT_S='7'");
  }, RUN_MS);

  test("a github join refuses a tracked repo on another forge before minting anything", async () => {
    const w = world({ screens: "drop", scenario: "join", env: { MATTSTACK_VMTEST_TRACK_REPO: "gitlab.com/acme/widgets" } });
    const { code } = await walk(w);
    expect(code).toBe(1);
    expect(phase(w, "preflight")?.status).toBe("fail");
    expect(phase(w, "preflight")?.reason).toContain("needs a repo on github.com");
    expect(calls(w)).not.toContain("rt-mint ");
  }, RUN_MS);

  test("a gitlab join tracks the fixture's repo with no override", async () => {
    const w = world({ screens: "drop", scenario: "join", forge: "gitlab" });
    await walk(w);
    expect(phase(w, "invite")?.status).toBe("pass");
    expect(calls(w)).toMatch(/rt-mint settings set mattstack\.tracking \{"repos":\{"gitlab\.com\/[^"]+"/);
  }, RUN_MS);

  test("a failed mint fails the invite phase before any guest is cloned, and still deletes the repo", async () => {
    const w = world({ screens: "drop", scenario: "join", mint: "fails" });
    const { code } = await walk(w);
    expect(code).toBe(1);
    const invite = phase(w, "invite");
    expect(invite?.status).toBe("fail");
    expect(invite?.reason).toContain("the invite relay answered 503");
    expect(phase(w, "clone")).toBeUndefined();
    expect(calls(w)).not.toContain("tart clone");
    expect(mintHomes(w)).toEqual([]);
    expect(phase(w, "teardown")?.status).toBe("pass");
    expect(calls(w)).toMatch(/gh repo delete mattstack-vmtest\/mattstack-vmtest-team-\S+ --yes/);
  }, RUN_MS);

  test("a mint past its limit is cut and ledgered as a timeout", async () => {
    const w = world({ screens: "drop", scenario: "join", env: { VM_PHASE_LIMIT_INVITE: "0" } });
    await walk(w);
    expect(phase(w, "invite")?.reason).toMatch(/^invite timed out after \d+s \(limit 0s\)/);
    expect(mintHomes(w)).toEqual([]);
  }, RUN_MS);
});
