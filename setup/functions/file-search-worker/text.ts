// Chunks out of a file's text. The text itself comes from _shared/extract.ts, which fabrik-apps reads email attachments
// with too, and the chunks from _shared/chunk.ts, which the intake cuts copied rows with too.
export { extractSections, type Extraction, type Outcome, type Section } from "../_shared/extract.ts";
export { CHAT_GAP_MINUTES, type Chunk, CHUNK_SIZE, CHUNKER, OVERLAP, safeEnd, splitChunks } from "../_shared/chunk.ts";
import { type Extraction, extractSections, type Outcome } from "../_shared/extract.ts";
import { type Chunk, CHUNKER, splitChunks } from "../_shared/chunk.ts";

/** A file's text as file search keeps it: its outcome, its sections and its chunks, cut by this chunker. */
export interface SearchText {
  outcome: Outcome;
  sections: { ordinal: number; place: string | null; body: string }[];
  chunks: Chunk[];
  chunker: number;
}

/** An extraction's sections and chunks, as record_file_text keeps them. */
export function cutForSearch(got: Extraction): SearchText {
  const extracted = got.outcome === "extracted";
  return {
    outcome: got.outcome,
    sections: extracted ? got.sections.map((s, i) => ({ ordinal: i, place: s.place, body: s.text.trim() })) : [],
    chunks: extracted ? splitChunks(got.sections) : [],
    chunker: CHUNKER,
  };
}

/**
 * Reads a file and cuts its text, as both file-search-worker and a person's computer record it with record_file_text.
 * The computer runs this same code, bundled by scripts/make-reader.mjs into the fabrik plugin's cli/lib/reader.mjs.
 */
export async function readForSearch(bytes: Uint8Array, contentType: string | null, name: string): Promise<SearchText> {
  return cutForSearch(await extractSections(bytes, contentType, name));
}
