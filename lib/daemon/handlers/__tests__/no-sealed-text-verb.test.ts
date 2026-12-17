import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { DAEMON_ROUTES } from "../../../../packages/rt-client/src/daemon-api/routes.ts";

describe("who can ask", () => {
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (name === "__tests__" || name === "node_modules") return [];
      return statSync(path).isDirectory() ? sources(path) : /\.(ts|mts)$/.test(name) ? [path] : [];
    });
  }

  const root = join(import.meta.dir, "..", "..", "..", "..");
  const files = [...sources(join(root, "commands")), ...sources(join(root, "lib", "mcp")), join(root, "lib", "command-tree-def.ts"), join(root, "lib", "module-registry.ts")];
  const naming = (name: RegExp) => files.filter((f) => name.test(readFileSync(f, "utf8")));
  // Every string at any depth; the API docs tests attach schema objects that make the routes cyclic, so each object is read once.
  const routes = () => {
    const seen = new WeakSet<object>();
    return JSON.stringify(DAEMON_ROUTES, (_k, v: unknown) => {
      if (typeof v !== "object" || v === null) return v;
      if (seen.has(v)) return undefined;
      seen.add(v);
      return v;
    });
  };

  test("no command tree verb, MCP tool or HTTP route names text:seal or text:open", () => {
    expect(naming(/text:(seal|open)\b|text(Seal|Open)\b/)).toEqual([]);
    expect(routes()).not.toMatch(/text:(seal|open)/);
  });

  test("no command tree verb, MCP tool or HTTP route names usage:level", () => {
    expect(naming(/usage:level\b|usageLevel\b/)).toEqual([]);
    expect(routes()).not.toMatch(/usage:level/);
  });
});
