// Writes src/icons.ts, the connector address's icon files and the MCP server's icons, from fabrik's mark,
// brand/favicon.svg, the one fabrik.tech serves. The PNGs and the favicon.ico are drawn from the SVG with
// rsvg-convert (brew install librsvg). Run it after the mark changes, then deploy again:
//   node workers/connector-front/make-icons.mjs
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MARK = new URL("../../brand/favicon.svg", import.meta.url);

/** The mark's SVG, and its SHA-256, which icons.ts records as the mark it was drawn from. */
export function mark() {
  const svg = readFileSync(MARK, "utf8");
  return { svg, sha256: createHash("sha256").update(svg).digest("hex") };
}

/** The mark drawn as a PNG of size by size pixels. */
function png(svg, size) {
  return execFileSync("rsvg-convert", ["--width", String(size), "--height", String(size), "--format", "png"], { input: svg });
}

/** A favicon.ico holding each PNG as it is, which every browser and favicon service reads. */
function ico(pngs) {
  const head = Buffer.alloc(6 + 16 * pngs.length);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(pngs.length, 4);
  let offset = head.length;
  pngs.forEach(({ size, data }, i) => {
    const at = 6 + 16 * i;
    head.writeUInt8(size >= 256 ? 0 : size, at); head.writeUInt8(size >= 256 ? 0 : size, at + 1);
    head.writeUInt16LE(1, at + 4); head.writeUInt16LE(32, at + 6);
    head.writeUInt32LE(data.length, at + 8); head.writeUInt32LE(offset, at + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...pngs.map((p) => p.data)]);
}

/** The favicon.ico of the mark at 16, 32 and 48 pixels. */
function faviconIco() {
  const { svg } = mark();
  return ico([16, 32, 48].map((size) => ({ size, data: png(svg, size) })));
}

/** icons.ts as this script writes it. */
export function iconsSource() {
  const { svg, sha256 } = mark();
  const b64 = (buf) => JSON.stringify(buf.toString("base64"));
  const icon96 = png(svg, 96);
  if (icon96.length >= 10_000) throw new Error(`the 96-pixel PNG is ${icon96.length} bytes; Claude takes an inline icon under 10 KB`);
  return `// Made by make-icons.mjs from brand/favicon.svg. Run make-icons.mjs again; do not change this file by hand.
/** The SHA-256 of the mark these were drawn from. */
export const MARK_SHA256 = ${JSON.stringify(sha256)};
/** The mark, as fabrik.tech serves it. */
export const ICON_SVG = ${JSON.stringify(svg)};
/** A favicon.ico of the mark at 16, 32 and 48 pixels, in base64. */
export const FAVICON_ICO = ${b64(faviconIco())};
/** The mark as PNGs, in base64, by size in pixels. */
export const ICON_PNG: Record<number, string> = {
  32: ${b64(png(svg, 32))},
  96: ${b64(icon96)},
  180: ${b64(png(svg, 180))},
  512: ${b64(png(svg, 512))},
};
`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  writeFileSync(new URL("./src/icons.ts", import.meta.url), iconsSource());
  console.log("src/icons.ts written");
}
