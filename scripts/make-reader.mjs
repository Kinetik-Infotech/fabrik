import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = new URL("./", import.meta.url);
const READER = new URL("./reader/", here);
const OUT = new URL("../plugins/fabrik/cli/lib/reader.mjs", here);
const ENTRY = fileURLToPath(new URL("../setup/functions/file-search-worker/text.ts", here));

export function pinned() {
  return JSON.parse(readFileSync(new URL("./package.json", READER), "utf8")).dependencies;
}

export function npmSpecifier(spec) {
  const m = /^npm:((?:@[^/@]+\/)?[^/@]+)@([^/]+)(\/.*)?$/.exec(spec);
  return m ? { name: m[1], version: m[2], path: m[3] ?? "" } : null;
}

export function npmPlugin(pins = pinned()) {
  return {
    name: "deno-npm",
    setup(build) {
      build.onResolve({ filter: /^npm:/ }, async ({ path, kind }) => {
        const got = npmSpecifier(path);
        if (!got) return { errors: [{ text: `${path} is not npm:<name>@<version>` }] };
        if (pins[got.name] !== got.version)
          return { errors: [{ text: `${path} imports ${got.name} ${got.version}, but reader/package.json pins ${pins[got.name] ?? "nothing"}` }] };
        const installed = JSON.parse(readFileSync(new URL(`./node_modules/${got.name}/package.json`, READER), "utf8")).version;
        if (installed !== got.version)
          return { errors: [{ text: `reader/node_modules holds ${got.name} ${installed}, not ${got.version}: run npm ci in scripts/reader` }] };
        const found = await build.resolve(`${got.name}${got.path}`, { kind, resolveDir: fileURLToPath(READER) });
        return found.errors.length ? { errors: found.errors } : { path: found.path };
      });
    },
  };
}

export async function readerSource() {
  const { build } = createRequire(new URL("./package.json", READER))("esbuild");
  const result = await build({
    stdin: { contents: `export { readForSearch, CHUNKER } from ${JSON.stringify(ENTRY)};`, resolveDir: fileURLToPath(here), loader: "ts" },
    bundle: true, platform: "node", format: "esm", target: "node20", write: false, minify: true, legalComments: "eof",
    plugins: [npmPlugin()], logLevel: "silent",
    external: ["node:*"],
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  });
  return result.outputFiles[0].text;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const text = await readerSource();
  writeFileSync(OUT, text);
  console.log(`reader.mjs written, ${Math.round(text.length / 1024)} KB`);
}
