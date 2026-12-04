#!/usr/bin/env node
// Makes the vectors of parts file search already stored on this computer, with the fabrik command's gte-small, and
// compares each with its stored vector by cosine similarity.
//
//   node scripts/compare-embeddings.mjs <parts.json> [--runtime native|web]
//
// <parts.json> is a list of { id, body, embedding }, where embedding is the stored vector as a list of 384 numbers, or
// as `v`, the vector's numbers times 32767 as 16-bit integers, big-endian, in base64. The administrator exports one with
// this query in Supabase's SQL editor, and saves its result as a file:
//
//   select json_agg(json_build_object('id', chunk_id, 'body', body, 'embedding', embedding::real[]))
//   from (select chunk_id, body, embedding from file_search.chunk
//         where state='embedded' and claimed_by is null order by random() limit 20) c;
//
// It prints each part's similarity, the lowest, and the runtime used, and exits 1 when any is under 0.999.
import process from "node:process";
import { readFileSync } from "node:fs";
import { arch, cpus, platform, release } from "node:os";
import { loadModel } from "../plugins/fabrik/cli/lib/embedding.mjs";

const THRESHOLD = 0.999;
const USAGE = "Usage: node scripts/compare-embeddings.mjs <parts.json> [--runtime native|web]";

export const cosine = (a, b) => {
  let dot = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; }
  return dot / Math.sqrt(x * y);
};

/** A part's stored vector, from its list of numbers or its 16-bit integers in base64. */
export function storedVector(part) {
  if (Array.isArray(part.embedding)) return part.embedding.map(Number);
  if (typeof part.embedding === "string") return JSON.parse(part.embedding);
  const bytes = Buffer.from(String(part.v ?? ""), "base64");
  return Array.from({ length: bytes.length / 2 }, (_, i) => bytes.readInt16BE(i * 2) / 32767);
}

async function main(argv) {
  const at = argv.indexOf("--runtime");
  const runtime = at === -1 ? undefined : argv[at + 1];
  const file = argv.find((a, i) => !a.startsWith("--") && (at === -1 || i !== at + 1));
  if (!file || (runtime !== undefined && !["native", "web"].includes(runtime))) { process.stderr.write(`${USAGE}\n`); return 2; }
  const parts = JSON.parse(readFileSync(file, "utf8"));
  const env = runtime === "web" ? { ...process.env, FABRIK_EMBED_RUNTIME: "web" } : process.env;
  const model = await loadModel({ env, say: line => process.stderr.write(`${line}\n`) });
  if (runtime === "native" && model.runtime !== "native") { process.stderr.write(`The native build did not load: ${model.why}\n`); return 1; }
  let lowest = 1;
  const started = Date.now();
  for (const part of parts) {
    const s = cosine(await model.embed(part.body), storedVector(part));
    lowest = Math.min(lowest, s);
    process.stdout.write(`${String(part.id).slice(0, 8)} ${String(part.body.length).padStart(5)} characters: ${s.toFixed(6)}\n`);
  }
  process.stdout.write(`${parts.length} parts on ${model.runtime} (${platform()} ${release()} ${arch()}, ${cpus()[0]?.model ?? "unknown CPU"}) in ${Date.now() - started} ms. Lowest: ${lowest.toFixed(6)}. ${lowest >= THRESHOLD ? "Every part is at or above" : "A part is under"} ${THRESHOLD}.\n`);
  return lowest >= THRESHOLD ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main(process.argv.slice(2));
