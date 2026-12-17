/** usage:level: how much Claude usage is left, as a level the board may show teammates. Socket only. */
import type { UsageLevel } from "../../usage-limits/level.ts";
import type { CommandResult } from "./types.ts";

export function createUsageLevelHandlers(deps: { level: () => UsageLevel | null }): {
  "usage:level": () => Promise<CommandResult<"usage:level">>;
} {
  return { "usage:level": async () => ({ ok: true, data: { level: deps.level() } }) };
}
