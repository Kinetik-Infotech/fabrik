import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MARK = new URL("../../brand/favicon.svg", import.meta.url);
const PAW = new URL("../../brand/beagle.png", import.meta.url);
const sha = (data) => createHash("sha256").update(data).digest("hex");

export function mark() {
  const svg = readFileSync(MARK, "utf8");
  return { svg, sha256: sha(svg) };
}

export function paw() {
  const data = readFileSync(PAW);
  return { data, sha256: sha(data) };
}

function pawPng(data, size) {
  return execFileSync("magick", ["png:-", "-resize", `${size}x${size}`, "-strip", "-define", "png:exclude-chunks=date,time", "png:-"], { input: data });
}

function png(svg, size) {
  return execFileSync("rsvg-convert", ["--width", String(size), "--height", String(size), "--format", "png"], { input: svg });
}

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

const faviconIco = (draw) => ico([16, 32, 48].map((size) => ({ size, data: draw(size) })));

export function iconsSource() {
  const { svg, sha256 } = mark();
  const beagle = paw();
  const b64 = (buf) => JSON.stringify(buf.toString("base64"));
  const icon96 = png(svg, 96);
  const paw96 = pawPng(beagle.data, 96);
  for (const [name, made] of [["fabrik's", icon96], ["Beagle's", paw96]]) {
    if (made.length >= 10_000) throw new Error(`${name} 96-pixel PNG is ${made.length} bytes; Claude takes an inline icon under 10 KB`);
  }
  const pawSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192"><image width="192" height="192" href="data:image/png;base64,${beagle.data.toString("base64")}"/></svg>`;
  return `export const MARK_SHA256 = ${JSON.stringify(sha256)};
export const ICON_SVG = ${JSON.stringify(svg)};
export const FAVICON_ICO = ${b64(faviconIco((size) => png(svg, size)))};
export const ICON_PNG: Record<number, string> = {
  32: ${b64(png(svg, 32))},
  96: ${b64(icon96)},
  180: ${b64(png(svg, 180))},
  512: ${b64(png(svg, 512))},
};
export const BEAGLE_SHA256 = ${JSON.stringify(beagle.sha256)};
export const BEAGLE_ICON_SVG = ${JSON.stringify(pawSvg)};
export const BEAGLE_FAVICON_ICO = ${b64(faviconIco((size) => pawPng(beagle.data, size)))};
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
