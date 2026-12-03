import { describe, expect, test } from "bun:test";
import { listAgentSafe } from "../../command-tree-resolve.ts";
import { TREE } from "../../command-tree-def.ts";
import { mcpTools } from "../tools.ts";

/** Adopting changes what a Mac trusts, so a person does it at a terminal; it is never a verb agents may run. */
describe("rt team adopt stays off the agent roster", () => {
  test("rt_verb's agent-safe set does not hold it", () => {
    expect(TREE.team?.subcommands?.adopt).toBeDefined();
    expect(listAgentSafe(TREE).filter(({ path }) => path.includes("adopt"))).toEqual([]);
  });

  test("no MCP tool is named for it", () => {
    expect(mcpTools().map((t) => t.name).filter((n) => n.includes("adopt"))).toEqual([]);
  });
});
