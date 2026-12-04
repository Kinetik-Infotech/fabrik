// Run with: deno test --allow-read --allow-env --allow-net --allow-sys --allow-import text-checks.ts
// Named so node --test, run in the fabrik plugin, leaves this Deno file alone.
import { assert, assertEquals } from "jsr:@std/assert@1";
import { PDFDocument, PDFName, StandardFonts } from "npm:pdf-lib@1.17.1";
// SheetJS 0.20.3, kept in _shared/vendor; _shared/vendor/sheetjs-0.20.3/SHA256SUMS records its files.
// @deno-types="../_shared/vendor/sheetjs-0.20.3/types/index.d.ts"
import * as XLSX from "../_shared/vendor/sheetjs-0.20.3/xlsx.mjs";
import { Document, Packer, Paragraph } from "npm:docx@9.7.2";
import { CHAT_GAP_MINUTES, extractSections, OVERLAP, CHUNK_SIZE, safeEnd, splitChunks } from "./text.ts";
import { checkPdf, NotRead, PDF_TEXT_CHARS, pdfSections, UNZIPPED_BYTES } from "../_shared/extract.ts";
import { Rc4 } from "../_shared/pdf-crypt.ts";
import { createCipheriv, createHash } from "node:crypto";
import { deflateSync } from "node:zlib";

async function pdfOf(pages: string[]): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const line of pages) {
    const page = pdf.addPage();
    if (line) page.drawText(line, { x: 50, y: 700, size: 12, font });
  }
  return await pdf.save();
}

Deno.test("a PDF's text is taken page by page, each chunk naming its page", async () => {
  const got = await extractSections(await pdfOf(["Wholesale price list for spring bedding.", "Delivery charges apply to orders under fifty pounds."]), "application/pdf", "prices.pdf");

  assertEquals(got.outcome, "extracted");
  assertEquals(splitChunks(got.sections), [
    { ordinal: 0, place: "page 1", body: "Wholesale price list for spring bedding.", section: 0 },
    { ordinal: 1, place: "page 2", body: "Delivery charges apply to orders under fifty pounds.", section: 1 },
  ]);
});

Deno.test("a PDF with no text is recorded as having none, not as an empty success", async () => {
  assertEquals(await extractSections(await pdfOf([""]), "application/pdf", "scan.pdf"), { outcome: "no_text", sections: [] });
});

Deno.test("a spreadsheet's sheets are taken as rows, each naming its sheet", async () => {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["SKU", "Name", "Price"], ["DV-100", "Duvet, king", 89]]), "Prices");
  const bytes = new Uint8Array(XLSX.write(book, { type: "array", bookType: "xlsx" }));

  const got = await extractSections(bytes, null, "prices.xlsx");

  assertEquals(got, { outcome: "extracted", sections: [{ place: "sheet Prices", text: 'SKU,Name,Price\nDV-100,"Duvet, king",89' }] });
});

Deno.test("a Word document's text is taken, and text files as they are", async () => {
  const doc = new Document({ sections: [{ children: [new Paragraph("Customer master notes."), new Paragraph("Second paragraph.")] }] });
  const word = await extractSections(new Uint8Array(await Packer.toBuffer(doc)), null, "notes.docx");
  const text = await extractSections(new TextEncoder().encode("Plain text file."), "text/plain", "notes.txt");

  assertEquals(splitChunks(word.sections).map((p) => p.body), ["Customer master notes.\n\nSecond paragraph."]);
  assertEquals(text, { outcome: "extracted", sections: [{ place: null, text: "Plain text file." }] });
});

Deno.test("a file of any other kind is unsupported", async () => {
  assertEquals(await extractSections(new Uint8Array([137, 80, 78, 71]), "image/png", "photo.png"), { outcome: "unsupported", sections: [] });
});

Deno.test("paragraphs join into chunks of at most the chunk size, each starting with the end of the one before", () => {
  const text = Array.from({ length: 30 }, (_, i) => `Paragraph ${i} ${"word ".repeat(30)}`).join("\n\n");

  const chunks = splitChunks([{ place: "page 1", text }]);

  assert(chunks.length > 1);
  for (const [i, chunk] of chunks.entries()) {
    assert(chunk.body.length <= CHUNK_SIZE, `chunk ${i} is ${chunk.body.length} characters`);
    assertEquals(chunk.ordinal, i);
    if (i > 0) assert(chunks[i - 1].body.endsWith(chunk.body.split("\n\n")[0]), `chunk ${i} does not overlap the one before`);
  }
});

Deno.test("a paragraph longer than a chunk is cut into overlapping chunks, none over the size", () => {
  const chunks = splitChunks([{ place: null, text: "x".repeat(3000) }]);

  assertEquals(chunks.map((p) => p.body.length), [1200, 1200, 1000]);
  assertEquals(chunks[1].body.slice(0, OVERLAP), chunks[0].body.slice(-OVERLAP));
});

Deno.test("paragraphs near the chunk size never carry an overlap that takes a chunk past it", () => {
  const paragraph = (i: number) => `Paragraph ${i} ` + "word ".repeat(218);
  const text = Array.from({ length: 6 }, (_, i) => paragraph(i)).join("\n\n");

  const chunks = splitChunks([{ place: null, text }]);

  assertEquals(chunks.length, 6);
  for (const chunk of chunks) assert(chunk.body.length <= CHUNK_SIZE, `a chunk is ${chunk.body.length} characters`);
});

Deno.test("a Markdown file is split at its headings, each section placed by its heading path", async () => {
  const text = "Opening words.\n\n# Guide\n\nAbout it.\n\n## Seeing rows\n\n1. Open the editor.\n2. Choose the schema.\n\n## Logs\n\nOpen the logs.\n";

  const got = await extractSections(new TextEncoder().encode(text), null, "guide.md");

  assertEquals(got.sections.map((s) => s.place), [null, "Guide", "Guide › Seeing rows", "Guide › Logs"]);
  assertEquals(got.sections[2].text, "## Seeing rows\n\n1. Open the editor.\n2. Choose the schema.\n");
});

Deno.test("a heading inside a fenced code block stays in its section", async () => {
  const text = "## Shell\n\n```sh\n# a comment, not a heading\necho hi\n```\n\n## Next\n\nMore.";

  const got = await extractSections(new TextEncoder().encode(text), "text/markdown", "notes");

  assertEquals(got.sections.map((s) => s.place), ["Shell", "Next"]);
  assert(got.sections[0].text.includes("# a comment, not a heading"));
});

Deno.test("no chunk crosses a section, and each names its section", () => {
  const long = (n: number) => Array.from({ length: n }, (_, i) => `Step ${i} ${"word ".repeat(40)}`).join("\n\n");
  const sections = [{ place: "A", text: long(8) }, { place: "B", text: "Short section." }, { place: "C", text: long(8) }];

  const chunks = splitChunks(sections);

  assertEquals([...new Set(chunks.map((c) => c.section))], [0, 1, 2]);
  assertEquals(chunks.filter((c) => c.section === 1).map((c) => c.body), ["Short section."]);
  for (const c of chunks) assert(sections[c.section].text.replace(/[ \t]+/g, " ").includes(c.body.split("\n\n")[0]), `chunk ${c.ordinal} is outside its section`);
});

Deno.test("headings underlined with === or --- split a Markdown file too", async () => {
  const text = "Guide\n=====\n\nAbout it.\n\nSeeing rows\n-----------\n\n1. Open the editor.\n\nA rule after a blank line\n\n---\n\nstays in its section.";

  const got = await extractSections(new TextEncoder().encode(text), null, "guide.md");

  assertEquals(got.sections.map((s) => s.place), ["Guide", "Guide › Seeing rows"]);
  assert(got.sections[1].text.startsWith("Seeing rows\n-----------"));
  assert(got.sections[1].text.includes("stays in its section."));
});

function odsOf(sheets: Record<string, unknown[][]>): Uint8Array {
  const book = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(sheets)) XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), name);
  return new Uint8Array(XLSX.write(book, { type: "array", bookType: "ods" }));
}

Deno.test("an OpenDocument spreadsheet's sheets are taken as CSV rows, each naming its sheet, in order", async () => {
  const bytes = odsOf({ Bible: [["SKU", "Name"], ["TEMP-P-006", "Duvet, king"]], Stock: [["SKU", "On hand"], ["TEMP-P-006", 12]] });

  const got = await extractSections(bytes, "application/vnd.oasis.opendocument.spreadsheet", "bible.ods");

  assertEquals(got, { outcome: "extracted", sections: [
    { place: "sheet Bible", text: 'SKU,Name\nTEMP-P-006,"Duvet, king"' },
    { place: "sheet Stock", text: "SKU,On hand\nTEMP-P-006,12" },
  ] });
});

Deno.test("an OpenDocument spreadsheet sent with no useful content type is read by its extension", async () => {
  const got = await extractSections(odsOf({ Only: [["A", "B"]] }), "application/octet-stream", "sku-uploads.ods");

  assertEquals(got, { outcome: "extracted", sections: [{ place: "sheet Only", text: "A,B" }] });
});

Deno.test("a file of a type fabrik does not read is unsupported", async () => {
  assertEquals(await extractSections(new Uint8Array([1, 2, 3]), "application/x-iwork-pages-sffpages", "notes.pages"), { outcome: "unsupported", sections: [] });
});

Deno.test("a Word file that unzips to over 100 MB is refused before it is read, by the bytes it inflates to", async () => {
  const { zipSync } = await import("npm:fflate@0.8.2");
  const bomb = zipSync({ "word/document.xml": new Uint8Array(UNZIPPED_BYTES + 1) }, { level: 9 });
  assert(bomb.length < 1024 * 1024, `${bomb.length} bytes zipped`);
  const refused = await extractSections(bomb, null, "bomb.docx").then(() => null, (e) => e);
  assert(refused instanceof NotRead, String(refused));
  assertEquals(refused.message, "The file unzips to over 100 MB.");
});

Deno.test("a ZIP file a reader could read differently from the check is refused", async () => {
  const { zipSync } = await import("npm:fflate@0.8.2");
  const zip = zipSync({ "word/document.xml": new TextEncoder().encode("<w:document/>") });
  const end = zip.length - 22;
  const refusedWith = async (bytes: Uint8Array) => (await extractSections(bytes, null, "x.docx").then(() => null, (e) => e))?.message ?? "read";
  const changed = (at: number, value: number, size: 2 | 4) => {
    const copy = zip.slice();
    const view = new DataView(copy.buffer);
    if (size === 2) view.setUint16(at, value, true); else view.setUint32(at, value, true);
    return copy;
  };
  const cd = new DataView(zip.buffer).getUint32(end + 16, true);
  const unreadable = "The file's list of the files it holds can't be read.";
  // Bytes in front of the first file, as a reader that scans from the start would skip.
  const prefixed = new Uint8Array(zip.length + 4);
  prefixed.set([0x6a, 0x75, 0x6e, 0x6b]);
  prefixed.set(zip, 4);
  // A ZIP64 locator just before the end record.
  const zip64 = new Uint8Array(zip.length + 20);
  zip64.set(zip.subarray(0, end));
  new DataView(zip64.buffer).setUint32(end, 0x07064b50, true);
  zip64.set(zip.subarray(end), end + 20);
  new DataView(zip64.buffer).setUint32(end + 20 + 16, cd, true);
  assertEquals({
    prefixed: await refusedWith(prefixed),
    zip64: await refusedWith(zip64),
    entries: await refusedWith(changed(end + 10, 0xffff, 2)),
    stated: await refusedWith(changed(cd + 24, 14, 4)),
    huge: await refusedWith(changed(cd + 24, UNZIPPED_BYTES + 1, 4)),
    local: await refusedWith(changed(18, 1, 4)),
  }, { prefixed: unreadable, zip64: unreadable, entries: unreadable, stated: unreadable, huge: "The file unzips to over 100 MB.", local: unreadable });
});

Deno.test("a ZIP file with an OLE file's first bytes, or a ZIP64 extra field, is checked and refused", async () => {
  const { zipSync } = await import("npm:fflate@0.8.2");
  const bomb = zipSync({ "xl/workbook.xml": new Uint8Array(UNZIPPED_BYTES + 1) }, { level: 9 });
  // The ZIP's first four bytes made an OLE file's: a reader that finds the end record still unzips it.
  const disguised = bomb.slice();
  disguised.set([0xd0, 0xcf, 0x11, 0xe0]);
  const disguisedRefused = await extractSections(disguised, null, "bomb.xls").then(() => null, (e) => e);
  // A small ZIP whose one file carries a ZIP64 extra field in its central header.
  const name = new TextEncoder().encode("a.xml"), body = new TextEncoder().encode("<a/>");
  const extra = new Uint8Array([0x01, 0x00, 0x08, 0x00, 4, 0, 0, 0, 0, 0, 0, 0]);
  const local = new Uint8Array(30 + name.length + body.length), central = new Uint8Array(46 + name.length + extra.length), end = new Uint8Array(22);
  const lv = new DataView(local.buffer), cv = new DataView(central.buffer), ev = new DataView(end.buffer);
  lv.setUint32(0, 0x04034b50, true); lv.setUint32(18, 4, true); lv.setUint32(22, 4, true); lv.setUint16(26, name.length, true);
  local.set(name, 30); local.set(body, 30 + name.length);
  cv.setUint32(0, 0x02014b50, true); cv.setUint32(20, 4, true); cv.setUint32(24, 4, true); cv.setUint16(28, name.length, true);
  cv.setUint16(30, extra.length, true); central.set(name, 46); central.set(extra, 46 + name.length);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, 1, true); ev.setUint16(10, 1, true); ev.setUint32(12, central.length, true); ev.setUint32(16, local.length, true);
  const zip64 = new Uint8Array([...local, ...central, ...end]);
  const zip64Refused = await extractSections(zip64, null, "a.xlsx").then(() => null, (e) => e);
  assertEquals([disguisedRefused?.message, zip64Refused?.message], ["The file unzips to over 100 MB.", "The file's list of the files it holds can't be read."]);
});

// ---- A PDF that unpacks to more than pdf.js can hold ----

const latin = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const asLatin = (b: Uint8Array) => Array.from(b, (x) => String.fromCharCode(x)).join("");
/** A PDF of hand-written objects, each [dictionary, stream data or none], for checkPdf alone. */
function rawPdf(objects: [string, Uint8Array?][], trailer = "<< /Root 1 0 R >>"): Uint8Array {
  let out = "%PDF-1.7\n";
  objects.forEach(([dict, data], i) => {
    out += `${i + 1} 0 obj\n${dict}\n`;
    if (data) out += `stream\n${asLatin(data)}\nendstream\n`;
    out += "endobj\n";
  });
  return latin(out + `trailer\n${trailer}\n%%EOF\n`);
}
const zlibOf = async (n: number, byte = 0x20) => {
  const { zlibSync } = await import("npm:fflate@0.8.2");
  return zlibSync(new Uint8Array(n).fill(byte), { level: 9 });
};
/** LZW as PDF writes it, with EarlyChange 1: a clear code, codes of 9 to 12 bits, and the end code. Any lead codes
 * come straight after the first clear code. */
function lzwOf(input: Uint8Array, lead: number[] = []): Uint8Array {
  const out: number[] = [];
  let acc = 0, bits = 0, width = 9, next = 258;
  const write = (code: number) => {
    acc = (acc << width) | code; bits += width;
    while (bits >= 8) { out.push((acc >>> (bits - 8)) & 255); bits -= 8; acc &= (1 << bits) - 1; }
  };
  const table = new Map<string, number>();
  write(256);
  lead.forEach(write);
  let w = "";
  for (const byte of input) {
    const wc = w + String.fromCharCode(byte);
    if (w === "" || table.has(wc)) { w = wc; continue; }
    write(w.length === 1 ? w.charCodeAt(0) : table.get(w)!);
    if (next < 4095) { table.set(wc, next++); if (next + 1 > 1 << width && width < 12) width++; }
    else { write(256); table.clear(); next = 258; width = 9; }
    w = String.fromCharCode(byte);
  }
  write(w.length === 1 ? w.charCodeAt(0) : table.get(w)!);
  write(257);
  if (bits) out.push((acc << (8 - bits)) & 255);
  return Uint8Array.from(out);
}
const notRead = (f: () => unknown) => { try { f(); return "read"; } catch (e) { return e instanceof NotRead ? e.message : `other: ${e}`; } };
const OVER = "The PDF unpacks to over 1 MB.";
const UNCOUNTED_PDF = "The PDF is built in a way whose unpacked size can't be counted, so its text isn't read.";

Deno.test("a PDF whose page unpacks to over 32 MB is refused before pdf.js opens it", async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage();
  const stream = pdf.context.flateStream(new Uint8Array(33 * 1024 * 1024).fill(0x20));
  page.node.set(PDFName.of("Contents"), pdf.context.register(stream));
  const bytes = await pdf.save();
  assert(bytes.length < 1024 * 1024, `${bytes.length} bytes`);
  const refused = await extractSections(bytes, "application/pdf", "bomb.pdf").then(() => null, (e) => e);
  assert(refused instanceof NotRead, String(refused));
  assertEquals(refused.message, "The PDF unpacks to over 32 MB.");
});

Deno.test("each filter pdf.js decodes is counted, alone and in a chain, and the count matches what it unpacks to", async () => {
  const flate = await zlibOf(2 * 1024 * 1024);
  const hex = latin(Array.from(flate, (b) => b.toString(16).padStart(2, "0")).join("") + ">");
  const rl = new Uint8Array(2 * 16384).map((_, i) => i % 2 ? 0x20 : 129); // 16,384 runs of 128 spaces: 2 MB
  const lzw = lzwOf(new Uint8Array(2 * 1024 * 1024).fill(0x41));
  const most = 1024 * 1024;
  assertEquals({
    flate: notRead(() => checkPdf(rawPdf([[`<< /Filter /FlateDecode >>`, flate]]), most)),
    short: notRead(() => checkPdf(rawPdf([[`<< /F /Fl >>`, flate]]), most)),
    escaped: notRead(() => checkPdf(rawPdf([[`<< /Fil#74er /Fl#61teDecode >>`, flate]]), most)),
    chained: notRead(() => checkPdf(rawPdf([[`<< /Filter [/ASCIIHexDecode /FlateDecode] >>`, hex]]), most)),
    runLength: notRead(() => checkPdf(rawPdf([[`<< /Filter /RunLengthDecode >>`, rl]]), most)),
    lzw: notRead(() => checkPdf(rawPdf([[`<< /Filter /LZWDecode >>`, lzw]]), most)),
    lzwUnder: notRead(() => checkPdf(rawPdf([[`<< /Filter /LZWDecode >>`, lzw]]), 3 * most)),
    flateUnder: notRead(() => checkPdf(rawPdf([[`<< /Filter /FlateDecode >>`, flate]]), 3 * most)),
  }, { flate: OVER, short: OVER, escaped: OVER, chained: OVER, runLength: OVER, lzw: OVER, lzwUnder: "read", flateUnder: "read" });
});

Deno.test("a picture isn't counted unless a font names it, and a PDF that can't be counted is refused", async () => {
  const flate = await zlibOf(2 * 1024 * 1024);
  const most = 1024 * 1024;
  const picture = `<< /Type /XObject /Subtype /Image /Width 1024 /Height 2048 /BitsPerComponent 8 /ColorSpace /DeviceGray /Filter /FlateDecode >>`;
  assertEquals({
    picture: notRead(() => checkPdf(rawPdf([["<< /Resources << /XObject << /Im1 2 0 R >> >> >>"], [picture, flate]]), most)),
    font: notRead(() => checkPdf(rawPdf([["<< /Type /FontDescriptor /FontFile2 2 0 R >>"], [picture, flate]]), most)),
    jpeg: notRead(() => checkPdf(rawPdf([["<< /Filter /DCTDecode >>", latin("\xff\xd8")]]), most)),
    indirect: notRead(() => checkPdf(rawPdf([["<< /Filter 2 0 R >>", flate], ["/FlateDecode"]]), most)),
    brace: notRead(() => checkPdf(rawPdf([["<< /X { /Filter /FlateDecode >>", flate]]), most)),
    locked: notRead(() => checkPdf(rawPdf([["<< /Type /Catalog >>"]], "<< /Root 1 0 R /Encrypt 2 0 R >>"), most)),
  }, {
    picture: "read", font: OVER, jpeg: UNCOUNTED_PDF, indirect: UNCOUNTED_PDF, brace: OVER,
    locked: "The PDF is locked with a password, so its text isn't read.",
  });
});

Deno.test("a picture is left out only when every reference to it is an XObject entry, and every stream pdf.js could reach is counted", async () => {
  const flate = await zlibOf(2 * 1024 * 1024);
  const most = 1024 * 1024;
  const picture = `<< /Type /XObject /Subtype /Image /Width 1024 /Height 2048 /BitsPerComponent 8 /ColorSpace /DeviceGray /Filter /FlateDecode >>`;
  const page = (resources: string, extra = "") => `<< /Type /Page /Resources ${resources} ${extra} >>`;
  // An object written inside another stream's data, before a false endstream, where an xref could point.
  const hidden = latin(`%PDF-1.7\n1 0 obj\n<< /Length 9999 >>\nstream\nendstream\n2 0 obj\n<< /Filter /FlateDecode >>\nstream\n${asLatin(flate)}\nendstream\nendobj\n`);
  assertEquals({
    drawn: notRead(() => checkPdf(rawPdf([[page("<< /XObject << /Im1 2 0 R >> >>")], [picture, flate]]), most)),
    drawnIndirect: notRead(() => checkPdf(rawPdf([[page("<< /XObject 3 0 R >>")], [picture, flate], ["<< /Im1 2 0 R >>"]]), most)),
    alsoContents: notRead(() => checkPdf(rawPdf([[page("<< /XObject << /Im1 2 0 R >> >>", "/Contents 2 0 R")], [picture, flate]]), most)),
    dictAlsoFont: notRead(() => checkPdf(rawPdf([[page("<< /XObject 3 0 R /Font 3 0 R >>")], [picture, flate], ["<< /Im1 2 0 R >>"]]), most)),
    inData: notRead(() => checkPdf(hidden, most)),
    commentHeader: notRead(() => checkPdf(latin(`%PDF-1.7\n1 0 % note\nobj\n<< /Filter /FlateDecode >>\nstream\n${asLatin(flate)}\nendstream\nendobj\n`), most)),
    nulHeader: notRead(() => checkPdf(latin(`%PDF-1.7\n1\x000\x00obj<< /Filter /FlateDecode >>\nstream\n${asLatin(flate)}\nendstream\nendobj\n`), most)),
    untied: notRead(() => checkPdf(latin(`%PDF-1.7\n1 0 objx << /Filter /FlateDecode >> stream\n${asLatin(flate)}\nendstream\n`), most)),
  }, { drawn: "read", drawnIndirect: "read", alsoContents: OVER, dictAlsoFont: OVER, inData: OVER, commentHeader: OVER, nulHeader: OVER, untied: UNCOUNTED_PDF });
});

// ---- checkPdf reads a PDF as pdf.js does ----

const MB = 1024 * 1024;
const PICTURE = "<< /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray /Filter /FlateDecode >>";
const drawn = (extra: string) => `<< /Type /Page /Resources << /XObject << /Im1 2 0 R >> >> ${extra} >>`;
const zlibOfBytes = async (b: Uint8Array) => (await import("npm:fflate@0.8.2")).zlibSync(b, { level: 9 });
const join = (...parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };
/** A deflate block of fixed codes, each a copy of 258 bytes from 1 byte back. The first copy reaches before the start,
 * which pdf.js fills with 0 and zlib refuses. */
function farCopies(copies: number): Uint8Array {
  const bits: number[] = [];
  const rev = (v: number, n: number) => { for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1); };
  bits.push(1, 1, 0);
  for (let k = 0; k < copies; k++) { rev(0b11000101, 8); rev(0, 5); }
  rev(0, 7);
  const out = new Uint8Array(Math.ceil(bits.length / 8));
  bits.forEach((b, i) => { out[i >> 3] |= b << (i & 7); });
  return join(Uint8Array.of(0x78, 0x9c), out);
}
/** ASCII85 of data whose first group is written with bytes pdf.js reads as digits and other readers skip. */
function ascii85Hiding(data: Uint8Array): Uint8Array {
  const target = ((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]) >>> 0;
  const allowed = Array.from({ length: 256 }, (_, b) => b).filter((b) => b > 0x75 && b !== 0x7a && b !== 0x7e);
  let head: number[] | undefined;
  search: for (const b0 of allowed) for (const b1 of allowed) for (const b2 of allowed) {
    const p = ((((b0 - 33) * 85 + (b1 - 33)) * 85 + (b2 - 33)) * 85 * 85) % 2 ** 32;
    const rest = (target - p + 2 ** 32) % 2 ** 32;
    for (const b3 of allowed) {
      const d4 = rest - (b3 - 33) * 85;
      if (d4 + 33 > 0x75 && d4 + 33 < 256 && d4 + 33 !== 0x7a && d4 + 33 !== 0x7e) { head = [b0, b1, b2, b3, d4 + 33]; break search; }
    }
  }
  if (!head) throw new Error("no group found");
  const out = [...head];
  for (let i = 4; i < data.length; i += 4) {
    const g = [0, 1, 2, 3].map((k) => data[i + k] ?? 0), n = ((g[0] << 24) | (g[1] << 16) | (g[2] << 8) | g[3]) >>> 0;
    const digits = [4, 3, 2, 1, 0].map((k) => Math.floor(n / 85 ** k) % 85 + 33);
    out.push(...digits.slice(0, Math.min(4, data.length - i) + 1));
  }
  return Uint8Array.from([...out, 0x7e, 0x3e]);
}

Deno.test("checkPdf reads objects, numbers and filters as pdf.js does, so no stream pdf.js decodes goes uncounted", async () => {
  const flate = await zlibOf(2 * MB);
  const most = MB;
  const deflate = flate.subarray(2);
  const early = latin("\nendstream\n");
  const storedEndstream = join(Uint8Array.of(0x78, 0x9c, 0x00, early.length, 0, ~early.length & 255, 0xff), early, deflate);
  const type3 = (proc: string) => rawPdf([
    ["<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1 1] /FontMatrix [1 0 0 1 0 0] /CharProcs << /a 3 0 R >> /Resources << /XObject << /Im1 2 0 R >> >> >>"],
    [PICTURE, flate], [`<< /Length ${proc.length} >>`, latin(proc)],
  ]);
  const objStm = async (dict: string, inner: string, pad = 0) =>
    rawPdf([[dict, await zlibOfBytes(join(latin(`2 0 ${inner}`), new Uint8Array(pad).fill(0x20)))]]);
  // pdf.js reads a stream inside an object stream. It also reads an object stream marked as a picture, and unpacks
  // all of it to reach the end of its last object.
  const streamInObjStm = await objStm("<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode >>", `<< /Filter /FlateDecode >>\nstream\n${asLatin(flate)}\nendstream`);
  const tenBytes = await zlibOf(10);
  const pictureObjStm = await objStm("<< /Subtype /Image /N 1 /First 4 /Filter /FlateDecode >>", "<< /Type /Page >>", 2 * MB);
  assertEquals({
    refWithoutSpace: notRead(() => checkPdf(rawPdf([[drawn("/Contents [2 0R]")], [PICTURE, flate]]), most)),
    keyNotAName: notRead(() => checkPdf(rawPdf([[drawn("7 /Contents 2 0 R")], [PICTURE, flate]]), most)),
    bracketAsValue: notRead(() => checkPdf(rawPdf([[drawn("/Junk ] /Contents 2 0 R")], [PICTURE, flate]]), most)),
    numberWithPoint: notRead(() => checkPdf(latin(`%PDF-1.7\n1 0 obj\n${drawn("/Contents 2 0 R")}\nendobj\n2.0 0 obj\n${PICTURE}\nstream\n${asLatin(flate)}\nendstream\nendobj\n`), most)),
    objAfterPoint: notRead(() => checkPdf(latin(`%PDF-1.7\n1 0.obj\n${drawn("/Contents 2 0 R")}\nendobj\n2 0 obj\n${PICTURE}\nstream\n${asLatin(flate)}\nendstream\nendobj\n`), most)),
    lengthByReference: notRead(() => checkPdf(rawPdf([["<< /Length 2 0 R /Filter [/Foo /FlateDecode] >>", storedEndstream], [String(storedEndstream.length)]]), most)),
    copyBeforeStart: notRead(() => checkPdf(rawPdf([["<< /Filter /FlateDecode >>", farCopies(2 * MB / 258)]]), most)),
    lzwCodeWithNoPrevious: notRead(() => checkPdf(rawPdf([["<< /Filter /LZWDecode >>", lzwOf(new Uint8Array(2 * MB).fill(0x41), [300, 256])]]), most)),
    ascii85Digits: notRead(() => checkPdf(rawPdf([["<< /Filter [/A85 /Fl] >>", ascii85Hiding(flate)]]), most)),
    predictorRows: notRead(() => checkPdf(rawPdf([["<< /Filter /FlateDecode /DecodeParms << /Predictor 2 /Columns 2000000 >> >>", tenBytes]]), most)),
    type3Draws: notRead(() => checkPdf(type3("1 0 0 0 1 1 d1 /Im1 Do"), most)),
    type3Inline: notRead(() => checkPdf(type3("1 0 0 0 1 1 d1 BI /W 1 /H 1 /IM true ID x EI"), most)),
    streamInObjStm: notRead(() => checkPdf(streamInObjStm, most)),
    objStmAsPicture: notRead(() => checkPdf(pictureObjStm, most)),
  }, {
    refWithoutSpace: OVER, keyNotAName: OVER, bracketAsValue: OVER, numberWithPoint: OVER, objAfterPoint: OVER,
    lengthByReference: OVER, copyBeforeStart: OVER, lzwCodeWithNoPrevious: OVER, ascii85Digits: OVER, predictorRows: OVER,
    type3Draws: OVER, type3Inline: UNCOUNTED_PDF, streamInObjStm: UNCOUNTED_PDF, objStmAsPicture: OVER,
  });
});

Deno.test("a locked PDF is refused however its trailer is written, and a picture's own soft mask isn't counted", async () => {
  const most = MB;
  const jpeg = "<< /Subtype /Image /Width 8 /Height 8 /BitsPerComponent 8 /ColorSpace /DeviceGray /Filter /DCTDecode >>";
  const masked = "<< /Subtype /Image /Width 8 /Height 8 /BitsPerComponent 8 /ColorSpace /DeviceRGB /Filter /DCTDecode /SMask 3 0 R >>";
  assertEquals({
    keyNotAName: notRead(() => checkPdf(rawPdf([["<< /Type /Catalog >>"]], "<< 7 /Root 1 0 R /Encrypt 2 0 R >>"), most)),
    softMask: notRead(() => checkPdf(rawPdf([[drawn("")], [masked, latin("\xff\xd8")], [jpeg, latin("\xff\xd8")]]), most)),
    softMaskAlsoContents: notRead(() => checkPdf(rawPdf([[drawn("/Contents 3 0 R")], [masked, latin("\xff\xd8")], [jpeg, latin("\xff\xd8")]]), most)),
  }, { keyNotAName: "The PDF is locked with a password, so its text isn't read.", softMask: "read", softMaskAlsoContents: UNCOUNTED_PDF });
});

Deno.test("a picture laid out as a page's contents, written as 2 0R, is refused before pdf.js opens it", async () => {
  const flate = await zlibOf(33 * MB);
  const bytes = rawPdf([[drawn("/Contents [2 0R]")], [PICTURE, flate]]);
  const refused = await extractSections(bytes, "application/pdf", "bomb.pdf").then(() => null, (e) => e);
  assert(refused instanceof NotRead, String(refused));
  assertEquals(refused.message, "The PDF unpacks to over 32 MB.");
});

Deno.test("an object pdf.js reads and checkPdf can't refuses the PDF, whatever form its number takes", async () => {
  const flate = await zlibOf(2 * MB);
  const deep = "[".repeat(600) + "]".repeat(600);
  const pdfWith = (head: string) => latin(`%PDF-1.7\n${head}\n${drawn(`/A ${deep} /Contents 2 0 R`)}\nendobj\n2 0 obj\n${PICTURE}\nstream\n${asLatin(flate)}\nendstream\nendobj\n`);
  assertEquals(
    Object.fromEntries(["1 0 obj", "+1 0 obj", "1.0 0 obj", "1 0.obj"].map((head) => [head, notRead(() => checkPdf(pdfWith(head), MB))])),
    { "1 0 obj": UNCOUNTED_PDF, "+1 0 obj": UNCOUNTED_PDF, "1.0 0 obj": UNCOUNTED_PDF, "1 0.obj": UNCOUNTED_PDF },
  );
  // A picture nothing references can only be reached through a reference checkPdf missed, so it is counted.
  assertEquals(notRead(() => checkPdf(rawPdf([["<< /Type /Catalog >>"], [PICTURE, flate]]), MB)), OVER);
});

Deno.test("a glyph stream checkPdf decodes again, one whose number it can't read, and a wide predictor row are all counted", async () => {
  const empty = await zlibOfBytes(new Uint8Array(0)), flate = await zlibOf(2 * MB);
  // A glyph marked as a picture is decoded again to read it. Counted, it passes the cap before its inline image.
  const bigGlyph = await zlibOfBytes(join(new Uint8Array(2 * MB).fill(0x20), latin(" BI ")));
  const glyphAsPicture = latin(`%PDF-1.7\n1 0 obj\n<< /Type /Font /Subtype /Type3 /CharProcs << /a 2 0 R >> >>\nendobj\n2 0 obj\n<< /Subtype /Image /Filter /FlateDecode >>\nstream\n${asLatin(bigGlyph)}\nendstream\nendobj\n`);
  // A glyph whose header pdf.js reads as 2 0 obj draws a picture that is otherwise only an XObject entry.
  const draws = latin("1 0 0 0 1 1 d1 /Im1 Do");
  const glyphNumberUnread = latin(`%PDF-1.7\n1 0 obj\n<< /Type /Font /Subtype /Type3 /CharProcs << /a 2 0 R >> /Resources << /XObject << /Im1 3 0 R >> >> >>\nendobj\n+2 0 obj\n<< /Length ${draws.length} >>\nstream\n${asLatin(draws)}\nendstream\nendobj\n3 0 obj\n${PICTURE}\nstream\n${asLatin(flate)}\nendstream\nendobj\n`);
  assertEquals({
    glyphAsPicture: notRead(() => checkPdf(glyphAsPicture, MB)),
    glyphNumberUnread: notRead(() => checkPdf(glyphNumberUnread, MB)),
    wideRow: notRead(() => checkPdf(rawPdf([["<< /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 2000000 >> >>", empty]]), MB)),
  }, { glyphAsPicture: OVER, glyphNumberUnread: OVER, wideRow: OVER });
});

Deno.test("glyphs read again share one cap, and a glyph list or page checkPdf can't parse refuses the PDF", async () => {
  const flate = await zlibOf(2 * MB);
  // Two glyphs marked as pictures, each under the cap and together over it. The second ends in an inline image.
  const half = await zlibOfBytes(new Uint8Array(0.7 * MB).fill(0x20));
  const halfThenImage = await zlibOfBytes(join(new Uint8Array(0.7 * MB).fill(0x20), latin(" BI ")));
  const twoGlyphs = latin(`%PDF-1.7\n1 0 obj\n<< /Type /Font /Subtype /Type3 /CharProcs << /a 2 0 R /b 3 0 R >> >>\nendobj\n` +
    [half, halfThenImage].map((d, i) => `${i + 2} 0 obj\n<< /Subtype /Image /Filter /FlateDecode >>\nstream\n${asLatin(d)}\nendstream\nendobj\n`).join(""));
  // The font's glyph list is an object checkPdf can't parse, and its glyph holds an inline image it can't count.
  const inline = latin("1 0 0 0 1 1 d1 BI /W 1 /H 1 /IM true ID x EI");
  const deepList = "[".repeat(600) + "]".repeat(600);
  const listUnread = latin(`%PDF-1.7\n1 0 obj\n<< /Type /Font /Subtype /Type3 /CharProcs 5 0 R >>\nendobj\n5 0 obj\n<< /A ${deepList} /a 2 0 R >>\nendobj\n2 0 obj\n<< /Length ${inline.length} >>\nstream\n${asLatin(inline)}\nendstream\nendobj\n`);
  // A page pdf.js reads and checkPdf can't, with a comment between its number and obj. Object 4 lists the picture
  // as an XObject entry, so it is referenced.
  const deep = "[".repeat(600) + "]".repeat(600);
  const commentHeader = latin(`%PDF-1.7\n1 0 % page\nobj\n${drawn(`/A ${deep} /Contents 2 0 R`)}\nendobj\n2 0 obj\n${PICTURE}\nstream\n${asLatin(flate)}\nendstream\nendobj\n4 0 obj\n<< /XObject << /Im1 2 0 R >> >>\nendobj\n`);
  // The glyph list has a readable decoy and a later definition, which pdf.js uses, that checkPdf can't parse.
  const listDecoy = latin(asLatin(listUnread).replace("5 0 obj\n<< /A", "5 0 obj\n<< >>\nendobj\n5 0 obj\n<< /A"));
  assertEquals({
    twoGlyphs: notRead(() => checkPdf(twoGlyphs, MB)),
    listDecoy: notRead(() => checkPdf(listDecoy, MB)),
    listUnread: notRead(() => checkPdf(listUnread, MB)),
    commentHeader: notRead(() => checkPdf(commentHeader, MB)),
  }, { twoGlyphs: OVER, listUnread: UNCOUNTED_PDF, listDecoy: UNCOUNTED_PDF, commentHeader: UNCOUNTED_PDF });
});

// ---- A PDF locked with an empty password, and text that grows without its streams growing ----

const LOCKED_PDFS = new URL("../../../test/fixtures/locked-pdfs/", import.meta.url);
const locked = (name: string) => Deno.readFile(new URL(name, LOCKED_PDFS));
const outcomeOf = async (bytes: Uint8Array) => {
  try {
    const got = await extractSections(bytes, "application/pdf", "x.pdf");
    return got.sections.map((s) => s.text.trim()).join(" | ");
  } catch (e) { return e instanceof NotRead ? e.message : `other: ${e}`; }
};

Deno.test("a PDF locked with an empty password is read as pdf.js reads it, with RC4 or AES, and its streams are counted decrypted", async () => {
  const kinds = ["rc4-40", "rc4-128", "aes-128", "aes-256", "aes-256-r5"];
  const got: Record<string, string> = {};
  for (const k of kinds) got[`text-${k}`] = await outcomeOf(await locked(`text-${k}.pdf`));
  for (const k of kinds.slice(0, 4)) got[`bomb-${k}`] = await outcomeOf(await locked(`bomb-${k}.pdf`));
  got.password = await outcomeOf(await locked("text-password.pdf"));
  // An update whose trailer names no /Encrypt, after one that does: pdf.js reads the newest, so the PDF isn't counted.
  got.mixed = await outcomeOf(new Uint8Array([...await locked("text-aes-128.pdf"), ...latin("\ntrailer\n<< /Root 1 0 R /Size 9 >>\n%%EOF\n")]));
  const read = "Locked text on page one.", over = "The PDF unpacks to over 32 MB.";
  assertEquals(got, {
    "text-rc4-40": read, "text-rc4-128": read, "text-aes-128": read, "text-aes-256": read, "text-aes-256-r5": read,
    "bomb-rc4-40": over, "bomb-rc4-128": over, "bomb-aes-128": over, "bomb-aes-256": over,
    password: "The PDF is locked with a password, so its text isn't read.",
    mixed: UNCOUNTED_PDF,
  });
});

Deno.test("reading stops once a PDF's text passes its cap or its time, though no stream grows", async () => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage();
  const form = pdf.context.register(pdf.context.flateStream(latin(`BT /F1 12 Tf 50 700 Td (${"Repeated words in a small form. ".repeat(12)}) Tj ET`),
    { Type: "XObject", Subtype: "Form", BBox: [0, 0, 600, 800], Resources: { Font: { F1: font.ref } } }));
  page.node.set(PDFName.of("Resources"), pdf.context.obj({ Font: { F1: font.ref }, XObject: { Fm1: form } }));
  page.node.set(PDFName.of("Contents"), pdf.context.register(pdf.context.flateStream(latin("/Fm1 Do\n".repeat(2000)))));
  const bytes = await pdf.save();
  const message = async (chars: number, seconds: number) => {
    try { await pdfSections(bytes.slice(), chars, seconds); return "read"; } catch (e) { return e instanceof NotRead ? e.message : `other: ${e}`; }
  };
  assertEquals({ chars: await message(100_000, 60), time: await message(PDF_TEXT_CHARS, 0.001), whole: await message(PDF_TEXT_CHARS, 60) }, {
    chars: "The PDF's text runs past 100,000 characters, so it isn't read.",
    time: "Reading the PDF's text took over 0.001 seconds, so it isn't read.",
    whole: "read",
  });
});

// ---- Locked PDFs whose streams pdf.js decrypts where the guard did not, or that pdf.js opens and the guard refused ----

/** A PDF locked with the standard security handler and an empty user password, built here from made-up content, so a
 * stream can be laid out as pdf.js would never be sent it by a writer. objects are [number, dictionary, data?]; LEN
 * in a dictionary is the data's length. A null trailer writes no xref table and no trailer. */
function lockedPdf(handler: { v: 2 | 4; cfm?: "V2" | "AESV2" | "AESV3"; encryptMetadata?: boolean },
  objects: (lock: { dict: string; id: string; encrypt: (n: number, data: Uint8Array) => Uint8Array }) => [number, string, Uint8Array?][],
  trailer: ((id: string) => string) | null): Uint8Array {
  const pad = Uint8Array.of(40, 191, 78, 94, 78, 117, 138, 65, 100, 0, 78, 86, 255, 250, 1, 8, 46, 46, 0, 182, 208, 104, 62, 128, 47, 12, 169, 254, 100, 83, 105, 122);
  const md5 = (...parts: Uint8Array[]) => { const h = createHash("md5"); for (const p of parts) h.update(p); return new Uint8Array(h.digest()); };
  const rounds = (key: Uint8Array, data: Uint8Array) => { let out = new Rc4(key).apply(data); for (let i = 1; i <= 19; i++) out = new Rc4(key.map((k) => k ^ i)).apply(out); return out; };
  const hex = (b: Uint8Array) => `<${[...b].map((x) => x.toString(16).padStart(2, "0")).join("")}>`;
  const id = latin("made-up-file-id!"), p = -3904, encryptMetadata = handler.encryptMetadata ?? true;
  let ownerKey = md5(join(latin("made-up-owner"), pad.subarray(0, 19)));
  for (let i = 0; i < 50; i++) ownerKey = md5(ownerKey);
  const o = rounds(ownerKey, pad);
  let hash = md5(pad, o, Uint8Array.of(p & 255, (p >> 8) & 255, (p >> 16) & 255, (p >>> 24) & 255), id,
    handler.v === 4 && !encryptMetadata ? Uint8Array.of(255, 255, 255, 255) : new Uint8Array(0));
  for (let i = 0; i < 50; i++) hash = md5(hash);
  const key = hash, u = join(rounds(key, md5(pad, id)), new Uint8Array(16));
  const cf = handler.v === 4
    ? `/CF << /StdCF << /AuthEvent /DocOpen /CFM /${handler.cfm} /Length 16 >> >> /StmF /StdCF /StrF /StdCF${encryptMetadata ? "" : " /EncryptMetadata false"}` : "";
  const dict = `<< /Filter /Standard /V ${handler.v} /R ${handler.v === 4 ? 4 : 3} /Length 128 /O ${hex(o)} /U ${hex(u)} /P ${p} ${cf} >>`;
  const encrypt = (n: number, data: Uint8Array) => {
    const objectKey = (salt: Uint8Array) => md5(key, Uint8Array.of(n & 255, (n >> 8) & 255, (n >> 16) & 255, 0, 0), salt).subarray(0, 16);
    if (handler.cfm !== "AESV2" && handler.cfm !== "AESV3") return new Rc4(objectKey(new Uint8Array(0))).apply(data);
    // pdf.js runs AESV3 as AES-256 with the 16-byte key padded with zeros.
    const aes = handler.cfm === "AESV2" ? createCipheriv("aes-128-cbc", objectKey(latin("sAlT")), new Uint8Array(16)) : createCipheriv("aes-256-cbc", join(key, new Uint8Array(16)), new Uint8Array(16));
    return join(new Uint8Array(16), new Uint8Array(aes.update(data)), new Uint8Array(aes.final()));
  };
  const parts: Uint8Array[] = [latin("%PDF-1.6\n")];
  const offsets = new Map<number, number>();
  let at = parts[0].length;
  for (const [n, d, data] of objects({ dict, id: `/ID [${hex(id)} ${hex(id)}]`, encrypt })) {
    offsets.set(n, at);
    const body = data ? join(latin(`${n} 0 obj\n${d.replace("LEN", String(data.length))}\nstream\n`), data, latin("\nendstream\nendobj\n")) : latin(`${n} 0 obj\n${d}\nendobj\n`);
    parts.push(body);
    at += body.length;
  }
  if (trailer) {
    const size = Math.max(...offsets.keys()) + 1;
    let xref = `xref\n0 ${size}\n0000000000 65535 f \n`;
    for (let i = 1; i < size; i++) xref += offsets.has(i) ? `${String(offsets.get(i)).padStart(10, "0")} 00000 n \n` : "0000000000 65535 f \n";
    parts.push(latin(`${xref}trailer\n${trailer(`/ID [${hex(id)} ${hex(id)}]`).replace("SIZE", String(size))}\nstartxref\n${at}\n%%EOF\n`));
  }
  return join(...parts);
}

/** A page whose content stream, number 5, draws MARK and then 2 MB of spaces, encrypted as the handler says unless
 * clear. The stream's dictionary carries extra. Object 6 is the handler, and the trailer names it. */
function lockedBomb(handler: Parameters<typeof lockedPdf>[0], extra: string, opts: { clear?: boolean; trailer?: boolean; more?: [number, string][] } = {}) {
  const content = new Uint8Array(deflateSync(latin(`BT /F1 12 Tf 50 700 Td (MARK) Tj ET\n${" ".repeat(2 * MB)}`)));
  return lockedPdf(handler, (lock) => [
    [1, "<< /Type /Catalog /Pages 2 0 R >>"], [2, "<< /Type /Pages /Kids [4 0 R] /Count 1 >>"],
    [3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"],
    [4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>"],
    [5, `<< ${extra.replace("ID", lock.id)} /Length LEN /Filter /FlateDecode >>`, opts.clear ? content : lock.encrypt(5, content)],
    [6, lock.dict], ...(opts.more ?? []).map(([n, d]): [number, string] => [n, d.replace("ID", lock.id)]),
  ], opts.trailer === false ? null : (id) => `<< /Size SIZE /Root 1 0 R /Encrypt 6 0 R ${id} >>`);
}

Deno.test("a locked PDF's stream that pdf.js decrypts is counted decrypted, whatever its /Type, cipher or trailer", async () => {
  const rc4 = { v: 2 as const };
  const cases: Record<string, Uint8Array> = {
    // A content stream typed /XRef, with the trailer's /Encrypt and /ID: pdf.js decrypts it when it draws the page.
    xrefTyped: lockedBomb(rc4, "/Type /XRef /Encrypt 6 0 R ID"),
    // A content stream typed /Metadata under /EncryptMetadata false: pdf.js reads it as it stands only as the
    // catalog's /Metadata, and decrypts it when it draws the page.
    metadataTypedRc4: lockedBomb({ v: 4, cfm: "V2", encryptMetadata: false }, "/Type /Metadata"),
    metadataTypedAes: lockedBomb({ v: 4, cfm: "AESV2", encryptMetadata: false }, "/Type /Metadata"),
    // A V4 handler naming AESV3: pdf.js runs AES-256 with its 16-byte key padded with zeros.
    aesv3: lockedBomb({ v: 4, cfm: "AESV3" }, ""),
    // No trailer: pdf.js's repair takes the first object with /Root as its trailer, which names no /Encrypt, so the
    // bomb stands in the clear. Another object names /Encrypt with no /Root.
    rootDecoy: lockedBomb(rc4, "", { clear: true, trailer: false, more: [[7, "<< /Root 1 0 R ID >>"], [8, "<< /Encrypt 6 0 R ID >>"]] }),
  };
  const got: Record<string, string> = {};
  for (const [name, bytes] of Object.entries(cases)) {
    // pdf.js opens each and decodes the whole stream to reach the end of the page.
    const text = (await pdfSections(bytes.slice())).map((s) => s.text).join("");
    got[name] = `${text.includes("MARK") ? "pdf.js reads it" : "pdf.js doesn't read it"}; ${notRead(() => checkPdf(bytes, MB))}`;
  }
  const refused = "pdf.js reads it; The PDF unpacks to over 1 MB.";
  assertEquals(got, { xrefTyped: refused, metadataTypedRc4: refused, metadataTypedAes: refused, aesv3: refused, rootDecoy: refused });
});

Deno.test("ordinary locked PDFs pdf.js opens are read: linearized, an uncompressed object stream, Type3 glyphs with no filter", async () => {
  const got: Record<string, string> = {};
  // qpdf names /Encrypt in a linearized file's first trailer only, as other writers do; the last names no /Root.
  got.linearized = await outcomeOf(await locked("text-aes-128-linearized.pdf"));
  got.objectStreams = await outcomeOf(await locked("text-rc4-128-object-streams.pdf"));
  // A Type3 font whose glyph is a stream with no filter. pdf.js decrypts the glyph's own bytes. The object after it is
  // laid out so that the glyph's key, run on past the glyph's end, would read it as an inline image.
  const glyph = latin("500 0 d0"), image = latin(" q BI /W 1 /H 1 /CS /G /BPC 8 ID x EI Q ");
  const between = latin(`\nendstream\nendobj\n8 0 obj\n<< /Length ${image.length} >>\nstream\n`);
  const type3 = lockedPdf({ v: 2 }, (lock) => [
    [1, "<< /Type /Catalog /Pages 2 0 R >>"], [2, "<< /Type /Pages /Kids [4 0 R] /Count 1 >>"],
    [4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /T3 6 0 R >> >> /Contents 5 0 R >>"],
    [5, "<< /Length LEN >>", lock.encrypt(5, latin("BT /T3 12 Tf 50 700 Td (a) Tj ET"))],
    [6, "<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1 1] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /g0 7 0 R >> /Encoding << /Differences [97 /g0] >> /FirstChar 97 /LastChar 97 /Widths [500] >>"],
    [7, "<< /Length LEN >>", lock.encrypt(7, glyph)],
    [8, "<< /Length LEN >>", lock.encrypt(7, join(glyph, between, image)).subarray(glyph.length + between.length)],
    [9, lock.dict],
  ], (id) => `<< /Size SIZE /Root 1 0 R /Encrypt 9 0 R ${id} >>`);
  got.type3 = await outcomeOf(type3);
  assertEquals(got, { linearized: "Locked text on page one.", objectStreams: "Locked text on page one.", type3: "a" });
});

const LONE_HALF = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

Deno.test("no cut splits an emoji in half, wherever the emoji falls", () => {
  for (let shift = 0; shift < 4; shift++) {
    const text = "y".repeat(shift) + Array.from({ length: 120 }, () => "x".repeat(48) + "😂").join("");
    const chunks = splitChunks([{ place: null, text }]);
    assert(chunks.length > 1);
    for (const chunk of chunks) assert(!LONE_HALF.test(chunk.body), `chunk ${chunk.ordinal} holds half an emoji (shift ${shift})`);
  }
  assertEquals(safeEnd("a😂b", 2), 1);
  assertEquals(safeEnd("a😂b", 3), 3);
});

Deno.test("a long paragraph of short lines is cut at line ends", () => {
  const text = Array.from({ length: 100 }, (_, i) => `line ${i} ${"z".repeat(30)}`).join("\n");
  const chunks = splitChunks([{ place: null, text }]);
  assert(chunks.length > 1);
  for (const chunk of chunks) {
    assert(chunk.body.length <= CHUNK_SIZE);
    assert(/^line \d+ z+$/.test(chunk.body.split("\n").at(-1)!), `chunk ${chunk.ordinal} ends mid-line`);
  }
});

/** A chat file as the whatsapp plugin's archive.mjs writes it. */
function chatFile(day: string, messages: { time: string; sender: string; text: string }[]) {
  const lines = messages.map((m, i) => {
    const [first, ...rest] = m.text.split("\n");
    return [`- ${m.time} **${m.sender}:** ${first} <!-- wa:ID${i} -->`, ...rest.map((l) => `  ${l}`)].join("\n");
  });
  return `# Josh Goff\n<!-- wa-chat:447700900000@s.whatsapp.net -->\n## ${day}\n\n${lines.join("\n")}\n`;
}
const clock = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

Deno.test("a chat day is chunked by whole messages, with no message ids, each placed by its day and times", async () => {
  const messages = Array.from({ length: 200 }, (_, i) => ({
    time: clock(9 * 60 + Math.floor(i / 2) + (i >= 100 ? 45 : 0)),
    sender: i % 3 ? "Josh Goff" : "Joel",
    text: `message ${i} about the contract 😂 ${"w".repeat(i % 40)}`,
  }));
  const got = await extractSections(new TextEncoder().encode(chatFile("2026-11-20", messages)), "text/markdown", "chat.md");
  const chunks = splitChunks(got.sections).filter((c) => c.place?.includes("2026-11-20"));

  assert(chunks.length > 1);
  const seen: number[] = [];
  for (const chunk of chunks) {
    const [head, ...lines] = chunk.body.split("\n");
    assert(/^(Josh Goff|Joel)(, (Josh Goff|Joel))?:$/.test(head), `chunk ${chunk.ordinal} does not name its senders: ${head}`);
    assert(!chunk.body.includes("<!--"), `chunk ${chunk.ordinal} holds a message id`);
    assert(chunk.body.length <= CHUNK_SIZE);
    assert(/^\d{2}:\d{2} (Josh Goff|Joel): message \d+/.test(lines[0]), `chunk ${chunk.ordinal} does not start on a message`);
    const first = lines[0].slice(0, 5), last = lines.at(-1)!.slice(0, 5);
    assertEquals(chunk.place, `Josh Goff › 2026-11-20 ${first === last ? first : `${first} to ${last}`}`);
    for (const line of lines) seen.push(Number(line.match(/message (\d+)/)![1]));
  }
  assertEquals(seen, Array.from({ length: 200 }, (_, i) => i), "every message once, in order");
  // Messages 99 and 100 are 46 minutes apart, so they are never in one chunk.
  assert(chunks.every((c) => !(c.body.includes("message 99 ") && c.body.includes("message 100 "))));
  assert(46 >= CHAT_GAP_MINUTES);
});

Deno.test("a chat message longer than a chunk is cut, each piece keeping its time and sender", async () => {
  const text = Array.from({ length: 300 }, (_, i) => `word${i}`).join(" ") + "\nsecond line " + "y ".repeat(400);
  const got = await extractSections(new TextEncoder().encode(chatFile("2026-11-21", [{ time: "10:15", sender: "Josh Goff", text }])), "text/markdown", "chat.md");
  const chunks = splitChunks(got.sections).filter((c) => c.place?.includes("2026-11-21"));

  assert(chunks.length > 1);
  for (const chunk of chunks) {
    assert(chunk.body.length <= CHUNK_SIZE);
    assert(chunk.body.startsWith("Josh Goff:\n10:15 Josh Goff: "), `piece ${chunk.ordinal} lost its sender`);
    assertEquals(chunk.place, "Josh Goff › 2026-11-21 10:15");
  }
});

Deno.test("a chat whose message opens a code block it never closes is still chunked day by day", async () => {
  const file = chatFile("2026-09-01", [
    { time: "16:50", sender: "Adrienne", text: "Payment details\n```Cash payments are welcome.```\nSee you tonight" },
    { time: "17:10", sender: "Laura", text: "Paid" },
  ]) + "\n## 2026-09-02\n\n- 12:34 **Adrienne:** ```Bring a towel <!-- wa:X1 -->\n- 12:40 **Laura:** Will do <!-- wa:X2 -->\n\n## 2026-09-07\n\n- 09:00 **Tracey:** Morning <!-- wa:X3 -->\n";
  const got = await extractSections(new TextEncoder().encode(file), "text/markdown", "chat.md");
  const places = splitChunks(got.sections).map((c) => c.place).filter((p) => p?.includes("2026-"));

  assertEquals(places, ["Josh Goff › 2026-09-01 16:50 to 17:10", "Josh Goff › 2026-09-02 12:34 to 12:40", "Josh Goff › 2026-09-07 09:00"]);
});
