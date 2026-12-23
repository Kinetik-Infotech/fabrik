export { extractSections, type Extraction, type Outcome, type Section } from "../_shared/extract.ts";
export { CHAT_GAP_MINUTES, type Chunk, CHUNK_SIZE, CHUNKER, OVERLAP, safeEnd, splitChunks } from "../_shared/chunk.ts";
import { type Extraction, extractSections, type Outcome } from "../_shared/extract.ts";
import { type Chunk, CHUNKER, splitChunks } from "../_shared/chunk.ts";

export interface SearchText {
  outcome: Outcome;
  sections: { ordinal: number; place: string | null; body: string }[];
  chunks: Chunk[];
  chunker: number;
}

export function cutForSearch(got: Extraction): SearchText {
  const extracted = got.outcome === "extracted";
  return {
    outcome: got.outcome,
    sections: extracted ? got.sections.map((s, i) => ({ ordinal: i, place: s.place, body: s.text.trim() })) : [],
    chunks: extracted ? splitChunks(got.sections) : [],
    chunker: CHUNKER,
  };
}

export async function readForSearch(bytes: Uint8Array, contentType: string | null, name: string): Promise<SearchText> {
  return cutForSearch(await extractSections(bytes, contentType, name));
}
