// Text out of a file: a PDF's pages, a spreadsheet's sheets, a Word document, Markdown or plain text. The file search worker
// reads a saved file with it, and fabrik-apps' mail_fetch_attachment an email attachment, so the two never disagree about
// what a file says. Each function that imports it deploys this file and the vendor folder beside it under _shared/.
import { getDocumentProxy } from "npm:unpdf@1.8.1";
// SheetJS 0.20.3, kept in the vendor folder beside this file and deployed with it: Supabase fetches imports only from
// hosts it allows, and SheetJS's own site is not one. vendor/sheetjs-0.20.3/SHA256SUMS records its files.
// @deno-types="./vendor/sheetjs-0.20.3/types/index.d.ts"
import * as XLSX from "./vendor/sheetjs-0.20.3/xlsx.mjs";
import mammoth from "npm:mammoth@1.12.3";
import { Inflate, strFromU8, unzipSync } from "npm:fflate@0.8.2";
import { Buffer } from "node:buffer";
import { checkPdf, NotRead } from "./pdf-guard.ts";
import { type Kind, kindOf } from "./kinds.ts";
export { checkPdf, NotRead, PDF_UNPACKED_BYTES } from "./pdf-guard.ts";
export { pdfSections };
export { type Kind, kindOf };

/** Never an empty success: a file with no text says so, and one nobody can read says that. */
export type Outcome = "extracted" | "no_text" | "unsupported";
export interface Section { place: string | null; text: string }
export interface Extraction { outcome: Outcome; sections: Section[] }

/** The most bytes a ZIP file (.docx, .xlsx, .ods) may hold once unzipped, and the most files in it. A small file can
 * unzip to gigabytes, so each is counted before the file is read. */
export const UNZIPPED_BYTES = 100 * 1024 * 1024;
export const ZIP_ENTRIES = 10_000;

const UNREADABLE = "The file's list of the files it holds can't be read.";

/** Refuses a ZIP file that unzips to more than UNZIPPED_BYTES or holds more than ZIP_ENTRIES files, before any reader
 * opens it. A file that starts with PK, or has an end of central directory record near its end, is a ZIP, and must be
 * a plain one: one disk, no ZIP64 record or extra field, its central directory right before that record, and each
 * file's sizes the same in its central header, its local header and any data descriptor after its data. Each file is inflated and its bytes counted, then dropped. Its deflate stream must end within its
 * compressed size and give exactly its stated size, so no reader that trusts either size, or reads to the stream's end,
 * gets more than was counted. A file with no end record and no PK at its start, such as an .xls, is no ZIP to any
 * reader, and is left alone. */
export function checkZip(bytes: Uint8Array, most = UNZIPPED_BYTES): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) => at + 2 <= bytes.length ? view.getUint16(at, true) : -1;
  const u32 = (at: number) => at + 4 <= bytes.length ? view.getUint32(at, true) : -1;
  // The end of central directory record: within the last 22 bytes and a comment of up to 65,535, found from the end,
  // as the readers find it.
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
    if (u32(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) {
    if (bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b) throw new NotRead(UNREADABLE);
    return;
  }
  const refuse = (ok: boolean, why = UNREADABLE) => { if (!ok) throw new NotRead(why); };
  const entries = u16(end + 10), size = u32(end + 12), offset = u32(end + 16);
  // One disk, no ZIP64 locator before the record, no field at ZIP64's 0xFFFF or 0xFFFFFFFF, and the central directory
  // ending right where the record starts.
  refuse(u16(end + 4) === 0 && u16(end + 6) === 0 && u16(end + 8) === entries && !(end >= 20 && u32(end - 20) === 0x07064b50)
    && entries !== 0xffff && size !== 0xffffffff && offset !== 0xffffffff && offset + size === end);
  refuse(entries <= ZIP_ENTRIES, `The file holds over ${ZIP_ENTRIES} files.`);
  const over = `The file unzips to over ${most / 1024 / 1024} MB.`;
  /** Whether an extra field block holds a ZIP64 field, 0x0001. */
  const zip64Extra = (from: number, length: number) => {
    for (let i = from; i + 4 <= from + length; i += 4 + u16(i + 2)) if (u16(i) === 0x0001) return true;
    return false;
  };
  let at = offset, total = 0, stated = 0;
  for (let n = 0; n < entries; n++) {
    refuse(u32(at) === 0x02014b50 && at + 46 <= end);
    const method = u16(at + 10), packed = u32(at + 20), unpacked = u32(at + 24), local = u32(at + 42);
    refuse(packed !== 0xffffffff && unpacked !== 0xffffffff && local !== 0xffffffff);
    stated += unpacked;
    refuse(unpacked <= most && stated <= most, over);
    refuse(!zip64Extra(at + 46 + u16(at + 28), u16(at + 30)));
    at += 46 + u16(at + 28) + u16(at + 30) + u16(at + 32);
    refuse(at <= end && u32(local) === 0x04034b50 && !zip64Extra(local + 30 + u16(local + 26), u16(local + 28)));
    const start = local + 30 + u16(local + 26) + u16(local + 28);
    refuse(start + packed <= offset);
    // The local header's sizes match the central header's. With bit 3 set they may be 0, and the data descriptor after
    // the data, with or without its signature, gives them, and must match too.
    const lp = u32(local + 18), lu = u32(local + 22);
    if (u16(local + 6) & 8) {
      refuse((lp === 0 && lu === 0) || (lp === packed && lu === unpacked));
      const d = u32(start + packed) === 0x08074b50 ? start + packed + 4 : start + packed;
      refuse(d + 12 <= offset && u32(d + 4) === packed && u32(d + 8) === unpacked);
    } else refuse(lp === packed && lu === unpacked);
    const data = bytes.subarray(start, start + packed);
    if (method === 0) {
      refuse(packed === unpacked);
      total += packed;
    } else {
      refuse(method === 8);
      let got = 0;
      const inflate = new Inflate((chunk) => {
        got += chunk.length;
        if (total + got > most) throw new NotRead(over);
      });
      try {
        // Small pushes, so no one chunk of output is large: deflate expands at most about a thousand times. The last
        // push is marked final, and fflate throws there when the stream hasn't ended.
        for (let i = 0; i < data.length; i += 4096) inflate.push(data.subarray(i, i + 4096), i + 4096 >= data.length);
      } catch (error) {
        if (error instanceof NotRead) throw error;
        throw new NotRead(UNREADABLE);
      }
      refuse(got === unpacked);
      total += got;
    }
    refuse(total <= most, over);
  }
  refuse(at === end);
}

/** The five XML entities, and numeric character references. `&amp;` last, so nothing decodes twice. */
function unescapeXml(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** A cell as CSV writes it: quoted when it holds a comma, a quote or a line break. */
const csvCell = (text: string) => /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;

/** An OpenDocument spreadsheet's sheets, one section each, as CSV rows. Only content.xml is
 * unzipped; each `<table:table>` is a sheet, and each cell's text is its `<text:p>` paragraphs. A
 * cell repeated across columns is written that many times, up to 1,024; trailing empty cells
 * and empty rows are dropped. */
function odsSections(bytes: Uint8Array): Section[] {
  const content = unzipSync(bytes, { filter: (file) => file.name === "content.xml" })["content.xml"];
  if (!content) throw new Error("The file has no content.xml, so it is not an OpenDocument spreadsheet");
  const xml = strFromU8(content);
  const sections: Section[] = [];
  for (const table of xml.split(/<table:table(?=[\s>])/).slice(1)) {
    const name = unescapeXml(table.match(/^[^>]*\btable:name="([^"]*)"/)?.[1] ?? "");
    const rows: string[] = [];
    for (const row of table.split(/<table:table-row\b/).slice(1)) {
      const cells: string[] = [];
      for (const cell of row.split(/<table:(?:covered-)?table-cell\b/).slice(1)) {
        const repeat = Math.min(Number(cell.match(/^[^>]*\btable:number-columns-repeated="(\d+)"/)?.[1] ?? 1), 1024);
        const paragraphs = [...cell.replace(/<text:line-break\b[^>]*\/?>/g, "\n").replace(/<text:tab\b[^>]*\/?>/g, "\t")
          .matchAll(/<text:p\b[^>]*>([\s\S]*?)<\/text:p>/g)].map((m) => unescapeXml(m[1].replace(/<[^>]+>/g, "")));
        const text = csvCell(paragraphs.join("\n"));
        for (let i = 0; i < repeat; i++) cells.push(text);
      }
      while (cells.length && cells[cells.length - 1] === "") cells.pop();
      if (cells.length) rows.push(cells.join(","));
    }
    sections.push({ place: `sheet ${name}`, text: rows.join("\n") });
  }
  return sections;
}

/** A Markdown file's sections, one per heading, `#` or underlined with `===` or `---`, each placed
 * by its heading path. Headings inside fenced code blocks are text. Text before the first heading
 * is a section with no place. */
function markdownSections(text: string): Section[] {
  const sections: Section[] = [];
  const path: string[] = [];
  let place: string | null = null;
  let lines: string[] = [];
  let fence: string | null = null;
  const close = () => { if (lines.join("").trim()) sections.push({ place, text: lines.join("\n") }); lines = []; };
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (marker && (fence === null || marker[0] === fence[0] && marker.length >= fence.length)) fence = fence === null ? marker : null;
    const heading = fence === null && !marker ? line.match(/^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/) : null;
    const title = lines.at(-1) ?? "";
    const underline = fence === null && !marker && lines.length > 0 && title.trim() !== ""
      && !/^ {0,3}([-*+]|\d+[.)]|>|#)/.test(title) ? line.match(/^ {0,3}(=+|-+)\s*$/) : null;
    const start = (level: number, text: string) => {
      close();
      path.length = level - 1;
      path[level - 1] = text;
      place = path.filter(Boolean).join(" › ");
    };
    if (heading) start(heading[1].length, heading[2]);
    else if (underline) {
      lines.pop();
      start(underline[1][0] === "=" ? 1 : 2, title.trim());
      lines.push(title);
    }
    lines.push(line);
  }
  close();
  return sections;
}

/** The most characters of text read from one PDF, and the longest its reading may take. A small PDF can draw the
 * same text many times over without its streams growing, and pdf.js holds that text while it builds it. */
export const PDF_TEXT_CHARS = 4 * 1024 * 1024;
export const PDF_READ_SECONDS = 20;

/** A PDF's pages, each one's text as unpdf's extractText gives it: each item's text, a line break after an item that
 * ends a line. Pages are read one at a time through pdf.js's text stream. Reading stops, and the PDF isn't read, once
 * the text passes PDF_TEXT_CHARS or the time PDF_READ_SECONDS. */
async function pdfSections(bytes: Uint8Array, chars = PDF_TEXT_CHARS, seconds = PDF_READ_SECONDS): Promise<Section[]> {
  const started = Date.now();
  const doc = await getDocumentProxy(bytes);
  const sections: Section[] = [];
  let total = 0;
  const check = () => {
    if (total > chars) throw new NotRead(`The PDF's text runs past ${chars.toLocaleString("en-GB")} characters, so it isn't read.`);
    if (Date.now() - started > seconds * 1000) throw new NotRead(`Reading the PDF's text took over ${seconds} seconds, so it isn't read.`);
  };
  try {
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const reader = page.streamTextContent().getReader();
      const parts: string[] = [];
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          for (const item of value.items as { str?: string; hasEOL?: boolean }[]) {
            if (item.str == null) continue;
            const piece = item.str + (item.hasEOL ? "\n" : "");
            total += piece.length;
            parts.push(piece);
          }
          check();
        }
      } finally {
        reader.releaseLock();
      }
      page.cleanup();
      sections.push({ place: `page ${i}`, text: parts.join("") });
      check();
    }
  } finally {
    await doc.loadingTask.destroy();
  }
  return sections;
}

export async function extractSections(bytes: Uint8Array, contentType: string | null, name: string): Promise<Extraction> {
  const kind = kindOf(contentType, name);
  if (!kind) return { outcome: "unsupported", sections: [] };
  if (kind === "word" || kind === "sheet" || kind === "ods") checkZip(bytes);
  let sections: Section[];
  if (kind === "pdf") {
    checkPdf(bytes);
    sections = await pdfSections(bytes);
  } else if (kind === "sheet") {
    const book = XLSX.read(bytes, { type: "array" });
    sections = book.SheetNames.map((sheet) => ({
      place: `sheet ${sheet}`,
      text: XLSX.utils.sheet_to_csv(book.Sheets[sheet], { blankrows: false }),
    }));
  } else if (kind === "ods") {
    sections = odsSections(bytes);
  } else if (kind === "word") {
    const { value } = await mammoth.extractRawText({ buffer: Buffer.from(bytes) });
    sections = [{ place: null, text: value }];
  } else if (kind === "markdown") {
    sections = markdownSections(new TextDecoder().decode(bytes));
  } else {
    sections = [{ place: null, text: new TextDecoder().decode(bytes) }];
  }
  sections = sections.filter((s) => s.text.trim() !== "");
  return { outcome: sections.length ? "extracted" : "no_text", sections };
}
