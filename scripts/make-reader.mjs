// Writes plugins/fabrik/cli/lib/reader.mjs, file-search-worker's own reader and chunker bundled for the person's
// computer, so a file's text read there is cut as the worker cuts it. It bundles readForSearch and CHUNKER from
// setup/functions/file-search-worker/text.ts, with setup/functions/_shared/extract.ts, chunk.ts and the vendored SheetJS,
// using esbuild. esbuild does not resolve Deno's npm: imports: each npm:<name>@<version>[/<path>] is resolved here to
// that package in reader/node_modules, and refused unless reader/package.json pins the same version. Run it after the
// worker's reader, the chunker or a pinned version changes:
//   (cd scripts/reader && npm ci --ignore-scripts) && node scripts/make-reader.mjs
// esbuild is pinned in reader/package.json too.
// The stand-in step file-search reads the same files with the worker and with reader.mjs, and compares them.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = new URL("./", import.meta.url);
const READER = new URL("./reader/", here);
const OUT = new URL("../plugins/fabrik/cli/lib/reader.mjs", here);
const ENTRY = fileURLToPath(new URL("../setup/functions/file-search-worker/text.ts", here));

/** The versions reader/package.json pins, by package name. */
export function pinned() {
  return JSON.parse(readFileSync(new URL("./package.json", READER), "utf8")).dependencies;
}

/** A Deno npm: specifier's package, version and path within it, or null for any other import. */
export function npmSpecifier(spec) {
  const m = /^npm:((?:@[^/@]+\/)?[^/@]+)@([^/]+)(\/.*)?$/.exec(spec);
  return m ? { name: m[1], version: m[2], path: m[3] ?? "" } : null;
}

/** The esbuild plugin that resolves each npm: import to its pinned package in reader/node_modules. */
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
        // esbuild resolves the bare name from reader/, as Node would, with each package's own exports.
        const found = await build.resolve(`${got.name}${got.path}`, { kind, resolveDir: fileURLToPath(READER) });
        return found.errors.length ? { errors: found.errors } : { path: found.path };
      });
    },
  };
}

/** reader.mjs's text, as this script writes it. */
export async function readerSource() {
  const { build } = createRequire(new URL("./package.json", READER))("esbuild");
  const result = await build({
    stdin: { contents: `export { readForSearch, CHUNKER } from ${JSON.stringify(ENTRY)};`, resolveDir: fileURLToPath(here), loader: "ts" },
    bundle: true, platform: "node", format: "esm", target: "node20", write: false, minify: true, legalComments: "eof",
    plugins: [npmPlugin()], logLevel: "silent",
    // Node's own modules stay imports, as Deno's node: imports are.
    external: ["node:*"],
    banner: { js: "// Made by scripts/make-reader.mjs from file-search-worker's reader. Run it again; do not change this file by hand.\nimport { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  });
  return result.outputFiles[0].text;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const text = await readerSource();
  writeFileSync(OUT, text);
  console.log(`reader.mjs written, ${Math.round(text.length / 1024)} KB`);
}
