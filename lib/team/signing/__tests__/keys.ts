import { execFileSync } from "child_process";
import { join } from "path";
import { childEnv } from "../../../subprocess.ts";

/** A fresh passphrase-less ed25519 key at `<dir>/<name>`; returns the private key path. */
export async function makeKey(dir: string, name: string): Promise<string> {
  const path = join(dir, name);
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", path], { env: childEnv(), stdio: "ignore" });
  return path;
}
