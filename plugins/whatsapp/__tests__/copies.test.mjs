import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

for (const [copy, source] of [
  ["plugins/whatsapp/mcp/lib/session.mjs", "plugins/fabrik/cli/lib/session.mjs"],
  ["plugins/whatsapp/mcp/lib/actor-file.mjs", "plugins/fabrik/cli/lib/actor-file.mjs"],
]) {
  test(`${copy} is fabrik's ${source}`, () => {
    const copied = readFileSync(join(ROOT, copy), "utf8");
    assert.equal(copied, readFileSync(join(ROOT, source), "utf8"));
  });
}
