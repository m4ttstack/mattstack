/**
 * Which app (mattstack.app = prod, mattstack-dev.app = dev) this process
 * belongs to. The launcher decides, the way NODE_ENV works: each app's
 * launchd jobs carry MATTSTACK_FLAVOR in their plist, the dev source wrapper
 * at ~/.local/bin/rt exports it, and a process nobody labelled falls back to
 * what it was built as (a compiled rt is the prod app's binary, a source run
 * is dev). Nothing on disk records an intended flavor.
 *
 * The entry points capture it once and delete the variable, so tmux, herdr
 * and agent sessions started under this process never inherit a flavor that
 * outlives the switch that set it.
 */

import { brand } from "../packages/brand/src/index.ts";

declare const RT_VERSION: string | undefined;

export type Flavor = "dev" | "prod";

export function buildFlavor(): Flavor {
  return typeof RT_VERSION !== "undefined" ? "prod" : "dev";
}

let captured: Flavor | null = null;

function fromEnv(env: Record<string, string | undefined>, built: Flavor): Flavor {
  const raw = env.MATTSTACK_FLAVOR;
  return raw === "dev" || raw === "prod" ? raw : built;
}

/** The captured flavor when an entry point took one, else read from `env` now. */
export function processFlavor(env?: Record<string, string | undefined>, built: Flavor = buildFlavor()): Flavor {
  if (env === undefined) return captured ?? fromEnv(process.env, built);
  return fromEnv(env, built);
}

/** Called first thing by cli.ts and the daemon's own entry. */
export function captureProcessFlavor(env: Record<string, string | undefined> = process.env): Flavor {
  captured = fromEnv(env, buildFlavor());
  delete env.MATTSTACK_FLAVOR;
  return captured;
}

export function __resetCapturedFlavor(): void {
  captured = null;
}

/** `rt --version --json`: what release and preflight assert the baked engine against. */
export function versionJson(version: string, engine: string | null, flavor: Flavor): string {
  return JSON.stringify({ rt: version, engine, flavor });
}

/**
 * `rt --version`'s output. The first line must stay exactly `rt <version>`:
 * the release workflow and the setup checklist's rt row read only that line.
 */
export function versionBanner(
  version: string,
  flavor: Flavor,
  built: Flavor,
  where: { execPath: string; sourceDir: string },
): string {
  const app = brand.bundleName(flavor);
  const path = flavor === "dev" && built === "dev" ? where.sourceDir : where.execPath;
  return `rt ${version}\n${flavor}  ${app} · ${path}`;
}

/** AppleScript addresses the app by this, since its file name changes in the horsey rename and its bundle id never does. */
export function bundleIdFor(flavor: Flavor): string {
  return flavor === "dev" ? "com.mattstack.app.dev" : "com.mattstack.app";
}

export function otherFlavor(flavor: Flavor): Flavor {
  return flavor === "dev" ? "prod" : "dev";
}

export function daemonLabelFor(flavor: Flavor): string {
  return flavor === "dev" ? "com.mattstack.daemon.dev" : "com.mattstack.daemon";
}

export function deckLabelFor(flavor: Flavor): string {
  return flavor === "dev" ? "com.mattstack.deck.dev" : "com.mattstack.deck";
}
