import { describe, expect, test } from "bun:test";
import { listAgentSafe } from "../../command-tree-resolve.ts";
import { TREE } from "../../command-tree-def.ts";
import { mcpTools } from "../tools.ts";

/** Accepting an anchor changes what a Mac trusts, so it happens at a terminal, by a person; issuing one stays off the agent roster with it. */
describe("anchor verbs stay off the agent roster", () => {
  test("rt_verb's agent-safe set holds neither anchor verb", () => {
    const anchorPaths = listAgentSafe(TREE).filter(({ path }) => path.includes("anchor"));
    expect(anchorPaths).toEqual([]);
    expect(TREE.team?.subcommands?.anchor?.subcommands?.accept).toBeDefined();
    expect(TREE.team?.subcommands?.anchor?.subcommands?.issue).toBeDefined();
  });

  test("no MCP tool is named for anchors", () => {
    expect(mcpTools().map((t) => t.name).filter((n) => n.includes("anchor"))).toEqual([]);
  });
});
