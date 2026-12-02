import { join } from "path";
import { runCapture } from "../../../subprocess.ts";

export async function makeKey(dir: string, name: string): Promise<string> {
  const path = join(dir, name);
  const r = await runCapture(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", name, "-f", path], { stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`ssh-keygen could not make a key: ${r.stderr.trim()}`);
  return path;
}
