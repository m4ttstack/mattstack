#!/usr/bin/env bun
// bun scripts/brand.ts get <field>: the brand file's values for shell scripts
// and workflows, one value per line.
// bun scripts/brand.ts env <prod|dev>: one flavor's bundle names as KEY=value
// lines, read by rt-tray/brand-env.sh in a single run.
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

function shellEnv(flavor: "prod" | "dev"): string {
  const bundle = flavor === "dev" ? brand.devName : brand.name;
  return [
    `BUNDLE_NAME=${bundle}`,
    `ALL_BUNDLE_NAMES=${(flavor === "dev" ? brand.allDevNames : brand.allNames).join(" ")}`,
    `DISPLAY_NAME=${flavor === "dev" ? bundle : brand.displayName}`,
    `URL_SCHEMES=${brand.allNames.join(" ")}`,
    `SU_FEED_URL=${brand.feedUrl}`,
  ].join("\n");
}

const [verb, arg] = process.argv.slice(2);
if (verb === "env" && (arg === "prod" || arg === "dev")) {
  process.stdout.write(`${shellEnv(arg)}\n`);
  process.exit(0);
}
const read = verb === "get" && arg ? FIELDS[arg] : undefined;
if (!read) {
  process.stderr.write(
    `usage: bun scripts/brand.ts get <field> | env <prod|dev>\nfields: ${Object.keys(FIELDS).join(", ")}\n`
  );
  process.exit(2);
}
const value = read();
process.stdout.write(`${(typeof value === "string" ? [value] : value).join("\n")}\n`);
