import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { SUITES } from "../ci/rename-rehearsal.ts";

// The rehearsal's plugin steps copy checks.yml's; this reads the workflow as text, so it is a no-* guard.
test("plugins runs claude plugin test for each plugin checks.yml tests", () => {
  const tested = SUITES.plugins.steps.filter((s) => s[0] === "claude" && s[1] === "plugin" && s[2] === "test").map((s) => s[3]);
  const inCi = [...readFileSync(".github/workflows/checks.yml", "utf8").matchAll(/claude plugin test (\S+)/g)].map((m) => m[1]);
  expect([...new Set(tested)].sort()).toEqual([...new Set(inCi)].sort());
});

test("plugins runs every plugin hook test checks.yml runs", () => {
  const yml = readFileSync(".github/workflows/checks.yml", "utf8");
  const block = yml.split("- name: Plugin hook tests")[1]!.split("- name:")[0]!;
  const inCi = block
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^(ba)?sh \S+\.sh$/.test(l));
  expect(inCi.length).toBeGreaterThan(0);
  const steps = SUITES.plugins.steps.map((s) => s.join(" "));
  for (const t of inCi) expect(steps).toContain(`bash -c cd plugins/mattstack && ${t}`);
});
