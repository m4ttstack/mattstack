import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ROOT } from "../ci/test-scope.ts";

type Step = { name?: string; run?: string; env?: Record<string, string> };
type Job = { if?: string; needs?: string | string[]; "runs-on"?: string; permissions?: Record<string, string>; steps: Step[] };
type Workflow = { on: Record<string, { paths?: string[] } | unknown>; jobs: Record<string, Job> };
const read = (name: string) => Bun.YAML.parse(readFileSync(join(ROOT, ".github", "workflows", name), "utf8")) as Workflow;
const workflow = read("nightly-rename-rehearsal.yml");

test("it runs on a schedule, by hand, and on a PR that changes it or the script", () => {
  expect(workflow.on.schedule).toEqual([{ cron: expect.any(String) }]);
  expect(Object.keys(workflow.on)).toContain("workflow_dispatch");
  expect((workflow.on.pull_request as { paths: string[] }).paths).toEqual([".github/workflows/nightly-rename-rehearsal.yml", "scripts/ci/rename-rehearsal.ts"]);
});

test("the rehearsal runs every suite on macOS, its folder under runner.temp", () => {
  const job = workflow.jobs["rename-rehearsal"]!;
  expect(job["runs-on"]).toBe("macos-latest");
  const run = job.steps.map((step) => step.run ?? "").join("\n");
  expect(run).toContain('bun scripts/ci/rename-rehearsal.ts --dir "${{ runner.temp }}" --suites unit,apps,mods,e2e,pty,ui,deck-dom,plugins,vm,swift');
});

test("only a scheduled red rehearsal reports, on an issue of its own", () => {
  const report = workflow.jobs.report!;
  expect(report.needs).toEqual(["rename-rehearsal"]);
  expect(report.if).toBe("always() && needs.rename-rehearsal.result != 'success' && github.event_name == 'schedule'");
  expect(report.permissions).toEqual({ issues: "write" });
  const own = report.steps.find((s) => s.run)!.env!.TITLE;
  const macos = read("nightly-macos.yml").jobs.report!.steps.find((s) => s.run)!.env!.TITLE;
  expect(own).toBeTruthy();
  expect(own).not.toBe(macos);
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rehearsal-report-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("the report opens an issue naming the run and how to reproduce it, or comments on the open one", () => {
  const step = workflow.jobs.report!.steps.find((s) => s.run)!;
  const calls = join(dir, "calls");
  writeFileSync(join(dir, "gh"), `#!/bin/bash\nprintf '%s\\n' "$*" >> "$CALLS"\n[ "$1 $2" = "issue list" ] && [ -n "$OPEN_ISSUE" ] && echo "$OPEN_ISSUE"\nexit 0\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const report = (openIssue: string) => {
    rmSync(calls, { force: true });
    const run = Bun.spawnSync(["bash", "-e", "-c", step.run!], {
      env: { PATH: `${dir}:${process.env.PATH}`, CALLS: calls, OPEN_ISSUE: openIssue, TITLE: step.env!.TITLE!, RUN: "https://example.invalid/run/1", RESULT: "failure" },
    });
    expect(run.exitCode).toBe(0);
    return existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [];
  };
  const made = report("");
  expect(made[1]).toStartWith(`issue create --title ${step.env!.TITLE} --body `);
  expect(made[1]).toContain("https://example.invalid/run/1");
  expect(made[1]).toContain("bun scripts/ci/rename-rehearsal.ts");
  expect(report("42")[1]).toStartWith("issue comment 42 --body ");
});
