#!/usr/bin/env bun
// bun scripts/brand.ts get <field>: the brand file's values for shell scripts
// and workflows, one value per line.
import { brand } from "../packages/brand/src/index.ts";

const FIELDS: Record<string, () => string | readonly string[]> = {
  name: () => brand.name,
  displayName: () => brand.displayName,
  devName: () => brand.devName,
  repoOwner: () => brand.repo.owner,
  repoName: () => brand.repo.name,
  repoSlug: () => brand.repoSlug,
  feedUrl: () => brand.feedUrl,
  assets: () => brand.assets,
  allNames: () => brand.allNames,
  allDevNames: () => brand.allDevNames,
  "bundleName:prod": () => brand.bundleName("prod"),
  "bundleName:dev": () => brand.bundleName("dev"),
};

const [verb, field] = process.argv.slice(2);
const read = verb === "get" && field ? FIELDS[field] : undefined;
if (!read) {
  process.stderr.write(`usage: bun scripts/brand.ts get <field>\nfields: ${Object.keys(FIELDS).join(", ")}\n`);
  process.exit(2);
}
const value = read();
process.stdout.write(`${(typeof value === "string" ? [value] : value).join("\n")}\n`);
