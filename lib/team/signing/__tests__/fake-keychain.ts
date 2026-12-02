import { childEnv } from "../../../subprocess.ts";
import type { AgeExecResult } from "../../../home/age-key.ts";
import type { SigningKeySeam } from "../keychain-key.ts";

const NOT_FOUND = "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.";

/** Fakes `security` with one in-memory item; every other command runs for real. */
export class FakeKeychain implements SigningKeySeam {
  item: string | null = null;
  adds = 0;
  argv: string[][] = [];
  private findFailure: { code: number; stderr: string } | null = null;
  private signFailure = false;
  private appearsOnAdd = false;

  failFind(code: number, stderr = "security: keychain locked"): void {
    this.findFailure = { code, stderr };
  }

  private addFailure = false;

  /** Every store fails, as a locked or full keychain would. */
  failAdds(on = true): void {
    this.addFailure = on;
  }

  /** Another process stores an item between this one's read and its write. */
  itemAppearsBeforeAdd(): void {
    this.appearsOnAdd = true;
  }

  failSign(): void {
    this.signFailure = true;
  }

  async run(cmd: string[], opts?: { input?: string }): Promise<AgeExecResult> {
    this.argv.push(cmd);
    if (cmd[0] === "security") {
      const service = cmd[cmd.indexOf("-s") + 1];
      if (service !== "mattstack-signing-key" || cmd[cmd.indexOf("-a") + 1] !== "mattstack") throw new Error(`wrong keychain item: ${cmd.join(" ")}`);
      if (cmd[1] === "find-generic-password") {
        if (this.findFailure !== null) return { code: this.findFailure.code, stdout: "", stderr: this.findFailure.stderr };
        return this.item === null ? { code: 44, stdout: "", stderr: NOT_FOUND } : { code: 0, stdout: `${this.item}\n`, stderr: "" };
      }
      if (cmd[1] === "add-generic-password") {
        if (this.addFailure) return { code: 25, stdout: "", stderr: "security: write failed" };
        if (this.appearsOnAdd && this.item === null) this.item = "c29tZW9uZSBlbHNl";
        if (this.item !== null && !cmd.includes("-U")) return { code: 45, stdout: "", stderr: "security: The specified item already exists in the keychain." };
        this.adds++;
        this.item = cmd[cmd.indexOf("-w") + 1]!;
        return { code: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected security call ${cmd.join(" ")}`);
    }
    if (this.signFailure && cmd[0] === "ssh-keygen" && cmd[1] === "-Y") return { code: 1, stdout: "", stderr: "ssh-keygen: sign failed" };
    const proc = Bun.spawn(cmd, { env: childEnv(), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    if (opts?.input !== undefined) proc.stdin.write(opts.input);
    proc.stdin.end();
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr };
  }
}
