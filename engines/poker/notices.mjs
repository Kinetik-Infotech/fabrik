import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const HERE = import.meta.dirname;
const TOOLCHAIN = "1.92.0";
const RULE = "=".repeat(100);
const THIN = "-".repeat(100);

const cargo = (...args) => execFileSync("cargo", args, { cwd: HERE, encoding: "utf8", maxBuffer: 64 << 20 });

const tree = cargo("tree", "--target", "wasm32-unknown-unknown", "-e", "normal,no-proc-macro", "--prefix", "none", "--format", "{p}");
const wanted = new Set(
  tree.split("\n").map((l) => l.replace(/ \(.*$/, "").trim()).filter(Boolean)
    .map((l) => l.replace(" v", "@"))
    .filter((id) => !id.startsWith("poker_engine@")),
);
const meta = JSON.parse(cargo("metadata", "--format-version", "1", "--filter-platform", "wasm32-unknown-unknown"));
const packages = meta.packages
  .filter((p) => wanted.has(`${p.name}@${p.version}`))
  .sort((a, b) => a.name.localeCompare(b.name));
const missing = [...wanted].filter((id) => !packages.some((p) => `${p.name}@${p.version}` === id));
if (missing.length) throw new Error(`no metadata for ${missing.join(", ")}`);

function licenceFiles(p) {
  const dir = dirname(p.manifest_path);
  const at = (name) => (existsSync(join(dir, name)) ? join(dir, name) : null);
  const mit = /\bMIT\b/.test(p.license ?? "");
  const main = (mit && (at("LICENSE-MIT") ?? at("LICENSE-MIT.md"))) || at("LICENSE") || at("LICENSE.md") || at("LICENSE.txt")
    || (p.license_file && join(dir, p.license_file));
  if (!main) throw new Error(`${p.name} ${p.version}: no licence file found in ${dir}`);
  const extra = ["COPYRIGHT", "NOTICE", ...(/Unicode/.test(p.license ?? "") ? ["LICENSE-UNICODE"] : [])].map(at).filter(Boolean);
  return [main, ...extra];
}

function copyrightLines(texts, p) {
  const found = texts.flatMap((t) => t.split("\n"))
    .map((l) => l.trim())
    .filter((l) => /^Copyright\s/.test(l) && !/[<[{](year|yyyy)/i.test(l));
  const lines = [...new Set(found)];
  const named = lines.some((l) => /[a-z]/i.test(l.replace(/^Copyright\s*(\(c\)|©)?/i, "")));
  if (named) return lines;
  const authors = (p.authors ?? []).map((a) => a.replace(/\s*<[^>]*>/, "").trim()).filter(Boolean);
  return [...lines, authors.length ? `Authors: ${authors.join(", ")}` : `Authors: the ${p.name} developers`];
}

function entry(title, licence, source, copyright, texts) {
  return [RULE, title, `Licence: ${licence}`, `Source: ${source}`, ...copyright, THIN, ...texts.map((t) => t.trimEnd() + "\n")].join("\n");
}

const out = [
  "Third-party notices for poker_engine_bg.wasm and poker_engine.js",
  "",
  "The WebAssembly holds the Rust crates below and Rust's standard library. Each entry gives the crate's",
  "copyright line and its licence, as the crate ships it. A crate offered under MIT or Apache 2.0 is used here",
  "under MIT. rs_poker carries fabrik's patch, rs_poker-5.0.0.patch beside this file.",
  "",
];
for (const p of packages) {
  const files = licenceFiles(p);
  const texts = files.map((f) => readFileSync(f, "utf8"));
  const dual = /\bMIT\b/.test(p.license) && /\bOR\b/.test(p.license);
  const licence = dual ? `${p.license}, used under MIT` : p.license;
  out.push(entry(`${p.name} ${p.version}`, licence, `https://crates.io/crates/${p.name}/${p.version}`, copyrightLines(texts, p), texts));
}

const doc = join(execFileSync("rustc", [`+${TOOLCHAIN}`, "--print", "sysroot"], { encoding: "utf8" }).trim(), "share/doc/rust");
out.push(entry(
  `Rust standard library ${TOOLCHAIN}`,
  "MIT OR Apache-2.0, used under MIT",
  "https://github.com/rust-lang/rust",
  [
    "Copyright (c) The Rust Project Contributors",
    "The notices of the standard library's own dependencies are in COPYRIGHT-library.html in Rust's documentation.",
  ],
  [readFileSync(join(doc, "licenses/MIT.txt"), "utf8")],
));
process.stdout.write(out.join("\n") + RULE + "\n");
