#!/usr/bin/env node
// Declaration emit for @kiorly/contracts with the native TypeScript 7 compiler (tsc). tsup 9 can no longer bundle declarations:
// its dts step uses the TypeScript JavaScript compiler API, which TypeScript 7 does not ship.
//   1. tsc --emitDeclarationOnly writes the .d.ts tree under dist/ (mirrors src/, relative specifiers already end in .js).
//   2. CommonJS declarations: every dist/**/*.d.ts is copied to .d.cts with relative ".js" specifiers rewritten to ".cjs".
//   3. Sub-entries of the package "exports" map: dist/<name>.d.ts|.d.cts re-export dist/<name>/index; the "index" entry is emitted directly (src/index.ts).
// Output is deterministic (no timestamps, sorted traversal), which keeps `npm run repro` byte-identical.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const SUB_ENTRIES = []; // entries whose source is src/<name>/index.ts
const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
execFileSync(process.execPath, [tsc, "-p", join(root, "tsconfig.build.json")], { cwd: root, stdio: "inherit" });

const walk = (dir) => readdirSync(dir).sort().flatMap((n) => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? walk(p) : [p];
});
const rewrite = (text) => text.replace(/(from\s+|import\s*\(\s*|import\s+)(["'])(\.{1,2}\/[^"']*?)\.js\2/g, (_m, pre, q, spec) => `${pre}${q}${spec}.cjs${q}`);
for (const f of walk(dist).filter((p) => p.endsWith(".d.ts"))) writeFileSync(f.replace(/\.d\.ts$/, ".d.cts"), rewrite(readFileSync(f, "utf8")));
for (const name of SUB_ENTRIES) {
  writeFileSync(join(dist, `${name}.d.ts`), `export * from "./${name}/index.js";\n`);
  writeFileSync(join(dist, `${name}.d.cts`), `export * from "./${name}/index.cjs";\n`);
}
console.log(`declarations: ${walk(dist).filter((p) => /\.d\.c?ts$/.test(p)).length} files`);
