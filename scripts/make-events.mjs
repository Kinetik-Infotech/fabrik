import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = new URL("./", import.meta.url);
const OUT = new URL("../plugins/fabrik/cli/lib/events.mjs", here);
const ICAL = new URL("../setup/functions/_shared/ical/", here);
const ENTRY = fileURLToPath(new URL("calendar.ts", ICAL));

export function madeFrom() {
  const hash = createHash("sha256");
  for (const name of readdirSync(ICAL).filter(n => n.endsWith(".ts") && !n.endsWith("-checks.ts")).sort()) hash.update(`${name}\n${readFileSync(new URL(name, ICAL), "utf8").replace(/\r\n/g, "\n")}\n`);
  return hash.digest("hex");
}

export async function eventsSource() {
  const { build } = createRequire(new URL("./reader/package.json", here))("esbuild");
  const result = await build({
    stdin: { contents: `export { occurrencesBetween, wallClock } from ${JSON.stringify(ENTRY)}; export { comingEvents, eventIdOf } from ${JSON.stringify(fileURLToPath(new URL("coming.ts", ICAL)))}; export const MADE_FROM = ${JSON.stringify(madeFrom())};`,
      resolveDir: fileURLToPath(here), loader: "ts" },
    bundle: true, platform: "node", format: "esm", target: "node20", write: false, minify: true, legalComments: "eof", logLevel: "silent",
  });
  return result.outputFiles[0].text;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const text = await eventsSource();
  if (process.argv.includes("--check")) {
    const same = readFileSync(OUT, "utf8") === text;
    console.log(same ? "ok - events.mjs is what make-events.mjs makes" : "FAIL - events.mjs differs from _shared/ical: run node scripts/make-events.mjs");
    process.exitCode = same ? 0 : 1;
  } else {
    writeFileSync(OUT, text);
    console.log(`events.mjs written, ${Math.round(text.length / 1024)} KB`);
  }
}
