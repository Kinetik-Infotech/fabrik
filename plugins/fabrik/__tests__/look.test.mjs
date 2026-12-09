// fabrik's look in the desktop and mobile apps: the hooks module hooks.json names, and colours Desktop paints.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { definition, definitionFor, DEFINITIONS } from "../hooks/look.mjs";
import { checkColors, makeColors } from "../hooks/make-colors.js";

const HOOKS = fileURLToPath(new URL("../hooks", import.meta.url));

for (const [brand, look] of Object.entries(DEFINITIONS)) {
  test(`Desktop paints ${look.label}'s look`, () => {
    const { theme, problems } = makeColors(look);
    assert.deepEqual(problems.filter(line => line.startsWith("Desktop won't paint")), []);
    assert.deepEqual(checkColors(theme).filter(line => line.startsWith("Desktop won't paint")), []);
    assert.equal(definitionFor(brand), look);
  });
}

test("fabrik's look is near-monochrome, Beagle's is cream, navy and gold, and anything but beagle is fabrik", () => {
  assert.deepEqual(Object.keys(DEFINITIONS), ["fabrik", "beagle"]);
  const fabrik = DEFINITIONS.fabrik, beagle = DEFINITIONS.beagle;
  assert.equal(fabrik.label, "fabrik");
  assert.equal(beagle.label, "Beagle");
  assert.deepEqual([fabrik.light.gray.anchors["surface-0"], fabrik.light.gray.anchors["surface-2"], fabrik.light.gray.anchors["text-primary"], fabrik.light.gray.anchors["text-muted"], fabrik.light.roles.accent],
    ["#F7F8FA", "#FFFFFF", "#141414", "#5B6470", "#141414"]);
  assert.deepEqual([fabrik.dark.gray.anchors["surface-0"], fabrik.dark.gray.anchors["surface-2"], fabrik.dark.gray.anchors["text-primary"]], ["#0E0F11", "#17191C", "#F2F3F5"]);
  assert.deepEqual([beagle.light.gray.anchors["surface-0"], beagle.light.gray.anchors["text-primary"], beagle.roles.accent], ["#F6F1E7", "#1B2433", "#E3A82B"]);
  for (const other of [undefined, null, "", "fabrik", "Beagle", "other"]) assert.equal(definitionFor(other), fabrik);
  assert.equal(definition, fabrik);
});

test("hooks.json names the Dashboard module beside the command hooks", () => {
  const config = JSON.parse(readFileSync(join(HOOKS, "hooks.json"), "utf8"));
  assert.deepEqual(config.modules, ["./dashboard.tsx"]);
  assert.ok(config.hooks.SessionStart.length > 0);
});
