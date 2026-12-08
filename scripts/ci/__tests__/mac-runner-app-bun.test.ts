import { expect, test } from "bun:test";
import { app, run, scratch } from "./mac-runner-fixture.ts";

// plutil reads the bundle id, so this runs on the Mac list.
test("the app's bundled bun is found by the prod bundle id, whatever the bundle is named", () => {
  const apps = scratch();
  app(apps, "renamed-dev", "com.mattstack.app.dev");
  const bun = app(apps, "renamed", "com.mattstack.app");
  expect(run("app_bun", { MAC_RUNNER_APPS: apps }).out).toBe(bun);
});
