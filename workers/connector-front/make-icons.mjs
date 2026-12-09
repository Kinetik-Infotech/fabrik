// Writes src/icons.ts, the connector addresses' icon files and the MCP server's icons. fabrik's are drawn from its mark,
// brand/favicon.svg, the one fabrik.tech serves, with rsvg-convert (brew install librsvg). Beagle's, for mcp.beagle.bot,
// are drawn from its paw, brand/beagle.png, 192 pixels square, with ImageMagick's magick (brew install imagemagick).
// Run it after either mark changes, then deploy again:
//   node workers/connector-front/make-icons.mjs
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MARK = new URL("../../brand/favicon.svg", import.meta.url);
const PAW = new URL("../../brand/beagle.png", import.meta.url);
const sha = (data) => createHash("sha256").update(data).digest("hex");

/** The mark's SVG, and its SHA-256, which icons.ts records as the mark it was drawn from. */
export function mark() {
  const svg = readFileSync(MARK, "utf8");
  return { svg, sha256: sha(svg) };
}

/** Beagle's paw as PNG bytes, and their SHA-256. */
export function paw() {
  const data = readFileSync(PAW);
  return { data, sha256: sha(data) };
}

/** The paw resized to size by size pixels, without the date chunks that would make each run's bytes differ. */
function pawPng(data, size) {
  return execFileSync("magick", ["png:-", "-resize", `${size}x${size}`, "-strip", "-define", "png:exclude-chunks=date,time", "png:-"], { input: data });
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

/** A favicon.ico of a mark at 16, 32 and 48 pixels, each drawn by draw(size). */
const faviconIco = (draw) => ico([16, 32, 48].map((size) => ({ size, data: draw(size) })));

/** icons.ts as this script writes it. */
export function iconsSource() {
  const { svg, sha256 } = mark();
  const beagle = paw();
  const b64 = (buf) => JSON.stringify(buf.toString("base64"));
  const icon96 = png(svg, 96);
  const paw96 = pawPng(beagle.data, 96);
  for (const [name, made] of [["fabrik's", icon96], ["Beagle's", paw96]]) {
    if (made.length >= 10_000) throw new Error(`${name} 96-pixel PNG is ${made.length} bytes; Claude takes an inline icon under 10 KB`);
  }
  // The paw has no SVG of its own, so Beagle's favicon.svg holds its 192-pixel PNG.
  const pawSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192"><image width="192" height="192" href="data:image/png;base64,${beagle.data.toString("base64")}"/></svg>`;
  return `// Made by make-icons.mjs from brand/favicon.svg and brand/beagle.png. Run make-icons.mjs again; do not change this file by hand.
/** The SHA-256 of the mark these were drawn from. */
export const MARK_SHA256 = ${JSON.stringify(sha256)};
/** The mark, as fabrik.tech serves it. */
export const ICON_SVG = ${JSON.stringify(svg)};
/** A favicon.ico of the mark at 16, 32 and 48 pixels, in base64. */
export const FAVICON_ICO = ${b64(faviconIco((size) => png(svg, size)))};
/** The mark as PNGs, in base64, by size in pixels. */
export const ICON_PNG: Record<number, string> = {
  32: ${b64(png(svg, 32))},
  96: ${b64(icon96)},
  180: ${b64(png(svg, 180))},
  512: ${b64(png(svg, 512))},
};
/** The SHA-256 of Beagle's paw, brand/beagle.png, these were drawn from. */
export const BEAGLE_SHA256 = ${JSON.stringify(beagle.sha256)};
/** Beagle's paw as an SVG holding its 192-pixel PNG. */
export const BEAGLE_ICON_SVG = ${JSON.stringify(pawSvg)};
/** A favicon.ico of the paw at 16, 32 and 48 pixels, in base64. */
export const BEAGLE_FAVICON_ICO = ${b64(faviconIco((size) => pawPng(beagle.data, size)))};
/** The paw as PNGs, in base64, by size in pixels. The 512-pixel one is enlarged from the 192-pixel paw. */
export const BEAGLE_ICON_PNG: Record<number, string> = {
  32: ${b64(pawPng(beagle.data, 32))},
  96: ${b64(paw96)},
  180: ${b64(pawPng(beagle.data, 180))},
  512: ${b64(pawPng(beagle.data, 512))},
};
`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  writeFileSync(new URL("./src/icons.ts", import.meta.url), iconsSource());
  console.log("src/icons.ts written");
}
