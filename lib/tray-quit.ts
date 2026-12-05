import { spawnSync } from "child_process";
import { bundleIdFor, type Flavor } from "./flavor.ts";
import { DEV_TRAY_APP_NAME, TRAY_APP_NAME } from "./rt-paths.ts";

/** The flavor's executable and process name, the same under either bundle name. */
export function trayAppName(flavor: Flavor): string {
  return flavor === "dev" ? DEV_TRAY_APP_NAME : TRAY_APP_NAME;
}

/**
 * Asks the flavor's app to quit by bundle id, then pkills its executable: a
 * retired tray with its window on screen turns an AppleScript quit into a
 * window close, so pkill is the quit that always lands.
 */
export function quitTrayApp(flavor: Flavor): void {
  spawnSync("osascript", ["-e", `tell application id "${bundleIdFor(flavor)}" to quit`], { stdio: "pipe", timeout: 3_000, env: process.env });
  pkillTrayApp(flavor);
}

export function pkillTrayApp(flavor: Flavor): void {
  spawnSync("pkill", ["-x", trayAppName(flavor)], { stdio: "pipe", env: process.env });
}
