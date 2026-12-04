// Every file a hosted function imports is in the list setup and update deploy it with. A file left off the list stays
// on the computer, and Supabase refuses the deploy with "Module not found".
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { functions } from "../../../setup/build.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE = resolve(HERE, "../../../setup/functions");
const LOCAL = /(?:from\s*|import\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g;

// Each file by the name it is deployed under, which keeps the folders it has on this computer, so an import of
// ../_shared/extract.ts from fabrik-apps/mail.ts finds _shared/extract.ts.
for (const f of functions(resolve(SOURCE, ".."))) {
  test(`${f.name} deploys every file it imports`, () => {
    const listed = new Set(f.files.map((x) => normalize(x.name)));
    const missing = new Set();
    for (const file of f.files.filter((x) => /\.(m?[jt]s)$/.test(x.name) && !x.name.endsWith(".d.ts"))) {
      const text = readFileSync(file.path, "utf-8");
      for (const [, path] of text.matchAll(LOCAL)) {
        const wanted = normalize(join(dirname(file.name), path));
        if (!listed.has(wanted)) missing.add(wanted);
      }
    }
    assert.deepEqual([...missing], []);
    assert.ok(listed.has(normalize(f.entrypoint_path)), `${f.entrypoint_path} is deployed`);
  });
}
