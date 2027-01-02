// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SKIP = new Set(["node_modules", ".next", "public"]);

function importedPackages(dir: string, out = new Set<string>()): Set<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      importedPackages(p, out);
      continue;
    }
    if (!/\.(tsx?|mjs|css)$/.test(e.name) || /\.test\.tsx?$/.test(e.name)) continue;
    const text = readFileSync(p, "utf8");
    for (const m of text.matchAll(/(?:from|import|require)\s*\(?\s*["']([^"']+)["']/g)) {
      const spec = m[1];
      if (spec.startsWith(".") || spec.startsWith("@/")) continue;
      const pkg = spec.startsWith("@") ? spec.split("/", 2).join("/") : spec.split("/", 1)[0];
      out.add(pkg);
    }
  }
  return out;
}

describe("app/package.json dead dependency guard", () => {
  it("imports every declared runtime dependency", () => {
    const pkg = JSON.parse(readFileSync(resolve(__dirname, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    const used = importedPackages(__dirname);
    const dead = Object.keys(pkg.dependencies).filter((d) => !used.has(d));
    expect(dead).toEqual([]);
  });
});
