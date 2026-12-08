import { expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brand } from "../../packages/brand/src/index.ts";
import { app, run, scratch } from "../ci/__tests__/mac-runner-fixture.ts";

test("no installed app means no bundled bun", () => {
  expect(run("app_bun", { MAC_RUNNER_APPS: scratch() }).code).not.toBe(0);
});

test("removal falls back to the installed runner's bun before the app's", () => {
  const apps = scratch();
  app(apps, "renamed", "com.mattstack.app");
  const hook = scratch();
  writeFileSync(join(hook, "bun"), "#!/bin/sh\n");
  chmodSync(join(hook, "bun"), 0o755);
  expect(run("runner_bun", { MAC_RUNNER_APPS: apps, HOOK_DIR: hook }).out).toBe(join(hook, "bun"));
});

test("the repo comes from the file install.sh wrote beside the rule, with no bun", () => {
  const hook = scratch();
  writeFileSync(join(hook, "repo"), "someone/renamed\n");
  expect(run("runner_repo", { MAC_RUNNER_APPS: scratch(), HOOK_DIR: hook }).out).toBe("someone/renamed");
});

test("without that file the repo comes from the checkout's brand", () => {
  const r = run("runner_repo", { MAC_RUNNER_APPS: scratch(), HOOK_DIR: scratch(), PATH: `${join(process.execPath, "..")}:/usr/bin:/bin` });
  expect(r.out).toBe(brand.repoSlug);
});
