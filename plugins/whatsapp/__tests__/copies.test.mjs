// The plugin carries copies of fabrik's sign-in code, since an installed plugin can't import another plugin's files.
// Each copy is fabrik's file below its two-line header.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The repository's root. Each pair is named by its path from it, so a change to either file runs this test.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

for (const [copy, source] of [
  ["plugins/whatsapp/mcp/lib/session.mjs", "plugins/fabrik/cli/lib/session.mjs"],
  ["plugins/whatsapp/mcp/lib/actor-file.mjs", "plugins/fabrik/cli/lib/actor-file.mjs"],
]) {
  test(`${copy} is fabrik's ${source}`, () => {
    const copied = readFileSync(join(ROOT, copy), "utf8");
    assert.equal(copied.slice(copied.indexOf("\n\n") + 2), readFileSync(join(ROOT, source), "utf8"));
  });
}
