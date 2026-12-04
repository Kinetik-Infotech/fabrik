// Chunks out of a file's text. The text itself comes from _shared/extract.ts, which fabrik-apps reads email attachments
// with too, and the chunks from _shared/chunk.ts, which the intake cuts copied rows with too.
export { extractSections, type Extraction, type Outcome, type Section } from "../_shared/extract.ts";
export { CHAT_GAP_MINUTES, type Chunk, CHUNK_SIZE, CHUNKER, OVERLAP, safeEnd, splitChunks } from "../_shared/chunk.ts";
