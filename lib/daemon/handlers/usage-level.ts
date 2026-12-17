/** usage:level: how much Claude usage is left, as a level the board may show teammates. Socket only. */
import type { UsageAnswer } from "../../usage-limits/level.ts";
import type { CommandResult } from "./types.ts";

export function createUsageLevelHandlers(deps: { level: () => UsageAnswer }): {
  "usage:level": () => Promise<CommandResult<"usage:level">>;
} {
  return { "usage:level": async () => ({ ok: true, data: deps.level() }) };
}
