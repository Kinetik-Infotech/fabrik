// File search's vectors, made on this computer: gte-small, mean pooled over every token and normalised, 384 numbers, as
// the file-search-worker hosted function makes them with Supabase's gte-small. The text is cut to [CLS], its first 510
// word pieces and [SEP]. The fabrik command uses it, as the person signed in, for `fabrik embed` and after upload_file.
//
// ONNX Runtime's native Node.js build, onnxruntime-node 1.27.0, runs the model on the platforms NATIVE_FILES lists:
// Windows x64, macOS arm64 and Linux x64. ONNX Runtime Web 1.27.0 runs it on one thread on any other computer, such as
// an Intel Mac, and wherever the native build fails to load. On Windows the native build needs the Visual C++ runtime
// at VC_RUNTIME or later.
//
// Nothing is installed with the plugin. On first use it downloads, into ~/.cache/fabrik/ (FABRIK_CACHE names another
// folder):
//  - models/gte-small-<revision>/: the model and its tokenizer, from Hugging Face at a pinned revision, each checked
//    against its pinned SHA-256 when it is downloaded and again each time the model loads.
//  - native/onnxruntime-node-1.27.0-<platform>/: onnxruntime-node and onnxruntime-common from npm's registry, each
//    tarball checked against npm's SHA-512 before a file of it is kept. Only this platform's files are kept.
//  - web/onnxruntime-web-1.27.0/: ONNX Runtime Web's three files that run the model, from npm's tarball, checked the
//    same way. It is downloaded only when the native build is not used.
// Each folder is built under a name of its own and renamed into place, so a run stopped part-way leaves nothing half made.
// FABRIK_EMBED_RUNTIME=web uses ONNX Runtime Web on any computer. FABRIK_EMBED_STAND_IN names a module whose
// embed(text) stands in for the model, for the tests.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

export const DIMENSIONS = 384;
const MAX_TOKENS = 512;

/** The model, the full one rather than a quantised one, so its vectors match Supabase's hosted gte-small. */
export const MODEL = {
  repo: "Xenova/gte-small",
  revision: "5927d1727bb12db490052a1b33265ad78058de08",
  files: {
    "tokenizer.json": { bytes: 711661, sha256: "da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0" },
    "onnx/model.onnx": { bytes: 133093490, sha256: "398a29991324e0b383afa13375d681ced3079c83e097fb1ebd9290d7498523b3" },
  },
};

/** The version of ONNX Runtime both builds are. */
export const ORT_VERSION = "1.27.0";

/** The npm packages, each at an exact version, with npm's SHA-512 of its tarball and its download size. */
export const PACKAGES = {
  node: { name: "onnxruntime-node", bytes: 100893124,
    tarball: `https://registry.npmjs.org/onnxruntime-node/-/onnxruntime-node-${ORT_VERSION}.tgz`,
    integrity: "sha512-QEzGwrvNBgv4uPVdnbHsOGG4G6T96mdlcFI8aAKPjMU8wOPpVocPXb6k3QGkaZagVTv2G9Bnnbo6Z3JdXr1fQw==" },
  common: { name: "onnxruntime-common", bytes: 66082,
    tarball: `https://registry.npmjs.org/onnxruntime-common/-/onnxruntime-common-${ORT_VERSION}.tgz`,
    integrity: "sha512-3KxL5wIVqa8Ex08jxSzncm9CMgw8CjOFyOQ7SxvG9o0cVLlhTNKXyIQuTbtX4tGPJEf73OER2xrjt4HJSBL4ow==" },
  web: { name: "onnxruntime-web", bytes: 31145737,
    tarball: `https://registry.npmjs.org/onnxruntime-web/-/onnxruntime-web-${ORT_VERSION}.tgz`,
    integrity: "sha512-ogDLsqIozHZwifPuN37OproAo0byX6t43/bP8GzeZWBWD6MOGExswFAx3up4NS/vvWBOg2u2PXomDt3rMmdQSg==" },
};

/** ONNX Runtime Web's files that run the model, in its tarball's dist folder, each with its SHA-256. */
export const WEB_FILES = {
  "ort.wasm.min.mjs": "9608e98a3fba9716f0cbd0bca0c94808b71dae2e9265ca3fe742ddc393a53ebc",
  "ort-wasm-simd-threaded.mjs": "0a1e718d99c41b22c21f2520ff4f9e883a6b5533856e398d21816ee8eb8185d3",
  "ort-wasm-simd-threaded.wasm": "d1ab1b94b16a65b29d710d0b587b29e7bed336827577623913479b8afe8113e6",
};

// onnxruntime-node's JavaScript, and onnxruntime-common's under node_modules, the same on every platform, each with its SHA-256.
const COMMON = "node_modules/onnxruntime-common/";
const NATIVE_JS = {
  "package.json": "024c3d4ca22bb1de71eb74c63e664d0138a392bb80b525ebbe6995b2f6ee3d92",
  "dist/backend.js": "a79e8019e7276a282987023f9d38d41063a99e563e5e1a6f38a73a7d39ea83ab",
  "dist/binding.js": "2a85ac5de943c7222aae5ca2897f52d73891f528d4295b701fab077470c668c0",
  "dist/index.js": "019eb02133b94b1f7fdf2d89eb93b590ce1288d271f7b280647fb3978e6391fa",
  "dist/version.js": "9f42bb38964171e12c8da4e191baa60490a5ee6fa58563c0e9a9167f5afc60b2",
  [`${COMMON}package.json`]: "740784b70b19207529b9a08229aaa4bf7c211afcc30ab4594daa32891ccffb94",
  [`${COMMON}dist/cjs/package.json`]: "091a04fa67c7907b98e106fcff8b964e13129754fce72d24f3025b97c4887fa3",
  [`${COMMON}dist/cjs/backend-impl.js`]: "3d25321895995f7e9480570b9a88f121049adf152e1829d0ecb11218da02d487",
  [`${COMMON}dist/cjs/backend.js`]: "325aaee7a2649ea27629666f3ca01c0d80b9751e704ce502e43a8352390749b4",
  [`${COMMON}dist/cjs/env-impl.js`]: "35cd8cac33973538eab471b68622c86c35a6896f4307d1a74c9ca0eda7abbac6",
  [`${COMMON}dist/cjs/env.js`]: "22c7647f8ca1c1b83b437a92b95fee1457fcb72866fa029616b8f146dc609be8",
  [`${COMMON}dist/cjs/index.js`]: "d7dd6cc9790e87299099fcd1b0ccb4969c01591d7eec0383a1c64dbea133dd1a",
  [`${COMMON}dist/cjs/inference-session-impl.js`]: "88d90723a169297855ad3b564b134c6b685b2661316c81f71fc80da1e203bae0",
  [`${COMMON}dist/cjs/inference-session.js`]: "458be26f316c5068d32a56ddbc30ca0aa687c636e079b3d161a69f0f14a683f1",
  [`${COMMON}dist/cjs/onnx-model.js`]: "667f5fdac4b6df25e17f8a864d4dc619507f541f9fa0aafb6d3572fcca1e25e5",
  [`${COMMON}dist/cjs/onnx-value.js`]: "8446854766f4955ce438a7338216f49223767ecc508bb502b73a3dc1a1f1998e",
  [`${COMMON}dist/cjs/tensor-conversion-impl.js`]: "9815e72c0bb91896035de93b3113a2256a1a998bc53c7b5e6bf5fb4e93714766",
  [`${COMMON}dist/cjs/tensor-conversion.js`]: "28cc462d4a9ea556ecc86c0e6d16a51d61b58d5bc5b4b7b48976b14bc8035bdc",
  [`${COMMON}dist/cjs/tensor-factory-impl.js`]: "a3204838a2c14416e4e61c968dc17c663ab3c9b8b2c4a8b7f2a1c5b06e3e5173",
  [`${COMMON}dist/cjs/tensor-factory.js`]: "13b8d735350b828a49bda8aeec50b1dac888cf42268006efc4312f50a88b6906",
  [`${COMMON}dist/cjs/tensor-impl.js`]: "11645352ba5d08971344717d3339f86aac560f84f29229b2ebe07f1ec8aa8905",
  [`${COMMON}dist/cjs/tensor-impl-type-mapping.js`]: "333110edbbffdb7575ea340cb341bcaf691862d6594a649db28097f7d8cb19b7",
  [`${COMMON}dist/cjs/tensor.js`]: "9097114de356750f36f28776fa6ccd08d13694f0f9aac9e7669c30b6c43153f7",
  [`${COMMON}dist/cjs/tensor-utils-impl.js`]: "e7b1db989d33d54bdd1807b080a0989ff0b10d5f7dd8c93b92bbf293103aa4d5",
  [`${COMMON}dist/cjs/tensor-utils.js`]: "d3f577e90dc2257c72ac728e5e6355c34af0342d971158d9f22b69d22aa97b8d",
  [`${COMMON}dist/cjs/trace.js`]: "faecd0df94998d786e2085d56aa6003449f1ac3b35c350e0d2762498604e5d72",
  [`${COMMON}dist/cjs/type-helper.js`]: "7f786da8d2a611ad751c70a74edf4d9acfccd26be8e5c6b1cb730f982892bf32",
  [`${COMMON}dist/cjs/version.js`]: "9f42bb38964171e12c8da4e191baa60490a5ee6fa58563c0e9a9167f5afc60b2",
};
/** Each platform's native files, by `${process.platform}-${process.arch}`: the JavaScript above, and the platform's
 * binding and ONNX Runtime library, each with its SHA-256. */
export const NATIVE_FILES = {
  "win32-x64": {
    ...NATIVE_JS,
    "bin/napi-v6/win32/x64/onnxruntime_binding.node": "dd50eb632300170576fda3648f4fcf00fbd44afca6a70efa53c57f85b272faf2",
    "bin/napi-v6/win32/x64/onnxruntime.dll": "273f9ef9cf755c6a0f342226a80448156c10ceb74db2ae8c8370dc98e75af0eb",
  },
  "darwin-arm64": {
    ...NATIVE_JS,
    "bin/napi-v6/darwin/arm64/onnxruntime_binding.node": "2b26ea21a9088b03eb2c37a6f18a18930747d5f7039af4a40e3dbcec436835a0",
    "bin/napi-v6/darwin/arm64/libonnxruntime.1.dylib": "89f692a3a1a224e4ad0b796b0e7c0bd81113b0741bfe84211eceef14d05a9e59",
  },
  "linux-x64": {
    ...NATIVE_JS,
    "bin/napi-v6/linux/x64/onnxruntime_binding.node": "0f52b3621eedeb415d946528e820259066fd38f2c3ad373b5fa46cc60de88ffc",
    "bin/napi-v6/linux/x64/libonnxruntime.so.1": "d8aff4aa8abee8fb2abb2f2f2459ffc94461e781e41b9f7c072829dd0d470221",
  },
};

export const platformName = () => `${process.platform}-${process.arch}`;
export const cacheRoot = (env = process.env) => resolve(env.FABRIK_CACHE || join(homedir(), ".cache", "fabrik"));
const modelDir = root => join(root, "models", `gte-small-${MODEL.revision}`);
const nativeDir = (root, platform) => join(root, "native", `onnxruntime-node-${ORT_VERSION}-${platform}`);
const webDir = root => join(root, "web", `onnxruntime-web-${ORT_VERSION}`);

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const sri = bytes => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
export const megabytes = n => `${Math.round(n / 1e6)} MB`;

/** Each file in folder whose bytes differ from its SHA-256 in files, or that is missing. */
export function changedFiles(folder, files) {
  return Object.entries(files).filter(([name, hash]) => {
    try { return sha256(readFileSync(join(folder, ...name.split("/")))) !== hash; } catch { return true; }
  }).map(([name]) => name);
}
const mismatch = (changed, folder) => new Error(`${changed.join(", ")} in ${folder} ${changed.length === 1 ? "does" : "do"} not match ${changed.length === 1 ? "its" : "their"} pinned SHA-256. Delete that folder, and fabrik embed downloads it again.`);
const modelHashes = () => Object.fromEntries(Object.entries(MODEL.files).map(([f, pin]) => [f, pin.sha256]));

/** Whether the runtime this computer would use and the model are here, so a vector is made without downloading anything. */
export function embeddingReady(env = process.env, platform = platformName()) {
  if (env.FABRIK_EMBED_STAND_IN) return true;
  const root = cacheRoot(env);
  const model = Object.keys(MODEL.files).every(f => existsSync(join(modelDir(root), f)));
  const native = NATIVE_FILES[platform] && env.FABRIK_EMBED_RUNTIME !== "web" && existsSync(join(nativeDir(root, platform), "package.json"));
  return model && Boolean(native || existsSync(join(webDir(root), Object.keys(WEB_FILES)[0])));
}

/** The bytes the first run downloads on a platform: the model, and the native packages or ONNX Runtime Web. */
export function firstDownload(platform = platformName(), env = process.env) {
  const model = Object.values(MODEL.files).reduce((n, f) => n + f.bytes, 0);
  return model + (NATIVE_FILES[platform] && env.FABRIK_EMBED_RUNTIME !== "web" ? PACKAGES.node.bytes + PACKAGES.common.bytes : PACKAGES.web.bytes);
}

/** The regular files of a tar archive, by path without its first folder, for the paths wanted. */
export function untar(archive, wanted) {
  const files = new Map();
  let longName = null;
  for (let at = 0; at + 512 <= archive.length;) {
    const header = archive.subarray(at, at + 512);
    if (header.every(b => b === 0)) break;
    const text = (from, to) => header.subarray(from, to).toString("utf8").replace(/\0.*$/s, "");
    const size = parseInt(text(124, 136).trim() || "0", 8);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = text(345, 500);
    let name = longName ?? (prefix ? `${prefix}/${text(0, 100)}` : text(0, 100));
    longName = null;
    const body = archive.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      // A pax header: its path record names the next entry.
      const path = body.toString("utf8").split("\n").map(line => line.replace(/^\d+ /, "")).find(line => line.startsWith("path="));
      if (path) longName = path.slice(5);
      continue;
    }
    if (type !== "0") continue;
    name = name.replace(/^[^/]+\//, "");
    if (wanted.includes(name)) files.set(name, Buffer.from(body));
  }
  return files;
}

/** A path inside a folder, or a throw for one that would climb out of it. */
function inside(folder, path) {
  const full = resolve(folder, path);
  if (!full.startsWith(resolve(folder) + sep)) throw new Error(`${path} would be written outside ${folder}.`);
  return full;
}

async function download(fetcher, url, what) {
  const res = await fetcher(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`${what} could not be downloaded: ${url} answered ${res.status}.`);
  return Buffer.from(await res.arrayBuffer());
}

/** Builds folder once with build(into), in a folder of its own renamed into place. */
async function buildOnce(folder, done, build) {
  if (existsSync(join(folder, done))) return folder;
  const building = `${folder}.${process.pid}.${Date.now()}.partial`;
  rmSync(building, { recursive: true, force: true });
  try {
    await build(building);
    mkdirSync(dirname(folder), { recursive: true });
    try { renameSync(building, folder); }
    catch (err) { if (!existsSync(join(folder, done))) throw err; }
  } finally {
    rmSync(building, { recursive: true, force: true });
  }
  return folder;
}

/** One npm package's files, each written under into at its path in files' names with prefix removed. */
async function unpack(fetcher, pkg, names, into, strip = "") {
  const tarball = await download(fetcher, pkg.tarball, `${pkg.name} ${ORT_VERSION}`);
  if (sri(tarball) !== pkg.integrity) throw new Error(`${pkg.name} ${ORT_VERSION} does not match npm's SHA-512 pinned for it, so nothing of it was kept.`);
  const want = names.map(n => strip + n);
  const files = untar(gunzipSync(tarball), want);
  for (const name of want) {
    if (!files.has(name)) throw new Error(`${pkg.name} ${ORT_VERSION} holds no ${name}.`);
    const file = inside(into, name.slice(strip.length));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, files.get(name));
  }
}

/** The model's folder: each file downloaded at the pinned revision, kept only when its size and SHA-256 match. */
export async function ensureModel({ env = process.env, fetcher = fetch, say = () => {} } = {}) {
  const dir = modelDir(cacheRoot(env));
  const missing = Object.keys(MODEL.files).filter(f => !existsSync(join(dir, f)));
  if (missing.length) say(`Downloading the gte-small model, ${megabytes(missing.reduce((n, f) => n + MODEL.files[f].bytes, 0))}, once.`);
  for (const file of missing) {
    const pin = MODEL.files[file];
    const body = await download(fetcher, `https://huggingface.co/${MODEL.repo}/resolve/${MODEL.revision}/${file}`, `gte-small's ${file}`);
    if (body.length !== pin.bytes || sha256(body) !== pin.sha256) throw new Error(`gte-small's ${file} does not match its pinned SHA-256, so it was not kept.`);
    const target = inside(dir, file), partial = `${target}.${process.pid}.partial`;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(partial, body);
    renameSync(partial, target);
  }
  return dir;
}

/** The native build's folder for platform: onnxruntime-node's JavaScript and this platform's files, with onnxruntime-common. */
export function ensureNative({ env = process.env, fetcher = fetch, say = () => {}, platform = platformName() } = {}) {
  const files = NATIVE_FILES[platform];
  if (!files) throw new Error(`onnxruntime-node ${ORT_VERSION} has no native build for ${platform}`);
  return buildOnce(nativeDir(cacheRoot(env), platform), "package.json", async into => {
    say(`Downloading ONNX Runtime's native build, ${megabytes(PACKAGES.node.bytes + PACKAGES.common.bytes)}, once. Only this computer's part of it is kept.`);
    const own = Object.keys(files).filter(n => !n.startsWith(COMMON));
    await unpack(fetcher, PACKAGES.common, Object.keys(files).filter(n => n.startsWith(COMMON)).map(n => n.slice(COMMON.length)), join(into, COMMON));
    await unpack(fetcher, PACKAGES.node, own, into);
  });
}

/** ONNX Runtime Web's folder. */
export function ensureWeb({ env = process.env, fetcher = fetch, say = () => {} } = {}) {
  const first = Object.keys(WEB_FILES)[0];
  return buildOnce(webDir(cacheRoot(env)), first, async into => {
    say(`Downloading ONNX Runtime Web, ${megabytes(PACKAGES.web.bytes)}, once.`);
    await unpack(fetcher, PACKAGES.web, Object.keys(WEB_FILES), into, "dist/");
  });
}

/** BERT's uncased WordPiece tokenizer, as a tokenizer.json's BertNormalizer, BertPreTokenizer and WordPiece give it. */
export function tokenizer(json, max = MAX_TOKENS) {
  const vocab = new Map(Object.entries(json.model.vocab));
  const CLS = vocab.get("[CLS]"), SEP = vocab.get("[SEP]"), UNK = vocab.get("[UNK]");
  const longest = json.model.max_input_chars_per_word ?? 100;
  const isControl = c => c !== "\t" && c !== "\n" && c !== "\r" && /\p{C}/u.test(c);
  const isSpace = c => /\s/u.test(c);
  const isCjk = cp => (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x20000 && cp <= 0x2a6df)
    || (cp >= 0x2a700 && cp <= 0x2b73f) || (cp >= 0x2b740 && cp <= 0x2b81f) || (cp >= 0x2b820 && cp <= 0x2ceaf)
    || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0x2f800 && cp <= 0x2fa1f);
  const isPunct = c => {
    const cp = c.codePointAt(0);
    return (cp >= 33 && cp <= 47) || (cp >= 58 && cp <= 64) || (cp >= 91 && cp <= 96) || (cp >= 123 && cp <= 126) || /\p{P}/u.test(c);
  };
  const normalize = text => {
    let out = "";
    for (const c of text) {
      const cp = c.codePointAt(0);
      if (cp === 0 || cp === 0xfffd || isControl(c)) continue;
      out += isSpace(c) ? " " : isCjk(cp) ? ` ${c} ` : c;
    }
    return out.normalize("NFD").replace(/\p{Mn}/gu, "").toLowerCase();
  };
  const words = text => {
    const out = [];
    let word = "";
    for (const c of text) {
      if (isSpace(c)) { if (word) out.push(word); word = ""; }
      else if (isPunct(c)) { if (word) out.push(word); out.push(c); word = ""; }
      else word += c;
    }
    if (word) out.push(word);
    return out;
  };
  const pieces = word => {
    const chars = [...word];
    if (chars.length > longest) return [UNK];
    const out = [];
    for (let start = 0; start < chars.length;) {
      let end = chars.length, found;
      for (; start < end; end--) {
        const sub = (start > 0 ? "##" : "") + chars.slice(start, end).join("");
        if (vocab.has(sub)) { found = vocab.get(sub); break; }
      }
      if (found === undefined) return [UNK];
      out.push(found);
      start = end;
    }
    return out;
  };
  return text => {
    const ids = [];
    for (const word of words(normalize(String(text)))) {
      ids.push(...pieces(word));
      if (ids.length >= max - 2) break;
    }
    return [CLS, ...ids.slice(0, max - 2), SEP];
  };
}

/** Mean pools a model's last hidden state over its n tokens, and normalises the result. */
export function pooled(hidden, n, d = DIMENSIONS) {
  const v = new Array(d).fill(0);
  for (let t = 0; t < n; t++) for (let k = 0; k < d; k++) v[k] += hidden[t * d + k];
  const norm = Math.hypot(...v);
  return v.map(x => x / norm);
}

/** embed(text) for an ONNX Runtime module and an open session: the text's vector, 384 numbers of length 1. */
function embedder(ort, session, encode) {
  return async text => {
    const ids = encode(text), n = ids.length;
    const tensor = values => new ort.Tensor("int64", BigInt64Array.from(values, BigInt), [1, n]);
    const out = await session.run({ input_ids: tensor(ids), attention_mask: tensor(ids.map(() => 1)), token_type_ids: tensor(ids.map(() => 0)) });
    return pooled(out.last_hidden_state.data, n);
  };
}

const modelBytes = folder => readFileSync(join(folder, "onnx", "model.onnx"));
const modelTokenizer = folder => tokenizer(JSON.parse(readFileSync(join(folder, "tokenizer.json"), "utf8")));

// The oldest Visual C++ runtime the Windows native build runs with: its DLLs are linked with MSVC 14.44, and an older
// MSVCP140.dll ends the whole process on ONNX Runtime's first lock rather than throwing.
export const VC_RUNTIME = [14, 44];

/** A Windows file's version from its VS_FIXEDFILEINFO, as [major, minor, build, revision], or null when it holds none. */
export function fileVersion(bytes) {
  const at = bytes.indexOf(Buffer.from([0xbd, 0x04, 0xef, 0xfe]));
  if (at < 0 || at + 16 > bytes.length) return null;
  const ms = bytes.readUInt32LE(at + 8), ls = bytes.readUInt32LE(at + 12);
  return [ms >>> 16, ms & 0xffff, ls >>> 16, ls & 0xffff];
}

const VC_INSTALL = "Microsoft's Visual C++ Redistributable for Visual Studio 2015-2022 (x64) installs a newer one";
/** Why the Visual C++ runtime in system32 cannot run the Windows native build, or null when it can. */
export function vcRuntimeProblem(system32) {
  let version;
  try { version = fileVersion(readFileSync(join(system32, "MSVCP140.dll"))); } catch { return `${join(system32, "MSVCP140.dll")} is missing. ${VC_INSTALL}`; }
  const [major, minor] = version ?? [0, 0];
  if (major > VC_RUNTIME[0] || (major === VC_RUNTIME[0] && minor >= VC_RUNTIME[1])) return null;
  return `The Visual C++ runtime's MSVCP140.dll is ${version ? version.join(".") : "of no readable version"}, older than ${VC_RUNTIME.join(".")}. ${VC_INSTALL}`;
}

/** gte-small on onnxruntime-node, after checking each file. Throws when a file differs, Windows' Visual C++ runtime is
 * missing or too old, or the native build fails to load. */
export async function loadNative(modelFolder, nativeFolder, platform = platformName(), system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32")) {
  const files = NATIVE_FILES[platform];
  if (!files) throw new Error(`onnxruntime-node ${ORT_VERSION} has no native build for ${platform}`);
  const changedModel = changedFiles(modelFolder, modelHashes());
  if (changedModel.length) throw mismatch(changedModel, modelFolder);
  const changed = changedFiles(nativeFolder, files);
  if (changed.length) throw mismatch(changed, nativeFolder);
  if (platform.startsWith("win32-")) {
    const problem = vcRuntimeProblem(system32);
    if (problem) throw new Error(problem);
  }
  const ort = createRequire(join(nativeFolder, "package.json"))(join(nativeFolder, "dist", "index.js"));
  ort.env.logLevel = "error";
  const session = await ort.InferenceSession.create(modelBytes(modelFolder));
  return embedder(ort, session, modelTokenizer(modelFolder));
}

/** gte-small on ONNX Runtime Web, on one thread, after checking each file. */
export async function loadWeb(modelFolder, webFolder) {
  const changedModel = changedFiles(modelFolder, modelHashes());
  if (changedModel.length) throw mismatch(changedModel, modelFolder);
  const changed = changedFiles(webFolder, WEB_FILES);
  if (changed.length) throw mismatch(changed, webFolder);
  const ort = await import(pathToFileURL(join(webFolder, "ort.wasm.min.mjs")).href);
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = pathToFileURL(join(webFolder, "/")).href;
  ort.env.logLevel = "error";
  const session = await ort.InferenceSession.create(modelBytes(modelFolder));
  return embedder(ort, session, modelTokenizer(modelFolder));
}

/** A vector, as file search's functions take it: '[n,n,...]'. */
export const asVector = numbers => `[${Array.from(numbers).join(",")}]`;

/**
 * The model, loaded once in this process: { runtime, why, embed(text) }. runtime is "native", "web" or "stand-in";
 * why says why the native build was not used, when it was not. With download false, a computer without the model and
 * a runtime gets a throw instead of a download.
 */
let loaded = null;
export function loadModel({ env = process.env, fetcher = fetch, say = () => {}, download: mayDownload = true, platform = platformName() } = {}) {
  loaded ??= load({ env, fetcher, say, mayDownload, platform }).catch(err => { loaded = null; throw err; });
  return loaded;
}

async function load({ env, fetcher, say, mayDownload, platform }) {
  if (env.FABRIK_EMBED_STAND_IN) {
    const standIn = await import(pathToFileURL(resolve(env.FABRIK_EMBED_STAND_IN)).href);
    return { runtime: "stand-in", why: null, embed: async text => Array.from(await standIn.embed(text)) };
  }
  if (!mayDownload && !embeddingReady(env, platform))
    throw new Error(`The gte-small model is not on this computer yet. fabrik embed downloads it and its runtime once, about ${megabytes(firstDownload(platform, env))}.`);
  const model = await ensureModel({ env, fetcher, say });
  let why = null;
  if (env.FABRIK_EMBED_RUNTIME === "web") why = "FABRIK_EMBED_RUNTIME asks for ONNX Runtime Web";
  else if (!NATIVE_FILES[platform]) why = `onnxruntime-node ${ORT_VERSION} has no native build for ${platform}`;
  else {
    try {
      const embed = await loadNative(model, await ensureNative({ env, fetcher, say, platform }), platform);
      return { runtime: "native", why: null, embed };
    } catch (err) { why = (err instanceof Error ? err.message : String(err)).replace(/\.$/, ""); }
  }
  // A run that may not download, such as upload_file's or --check's, uses ONNX Runtime Web only when it is already here.
  if (!mayDownload && !existsSync(join(webDir(cacheRoot(env)), Object.keys(WEB_FILES)[0])))
    throw new Error(`The native build was not used: ${why}. ONNX Runtime Web is not on this computer yet: fabrik embed downloads it once, about ${megabytes(PACKAGES.web.bytes)}.`);
  say(`Making vectors with ONNX Runtime Web, on one thread: ${why}.`);
  return { runtime: "web", why, embed: await loadWeb(model, await ensureWeb({ env, fetcher, say })) };
}

/** One text's vector, with the model loaded once. */
export async function embed(text, options) {
  return (await loadModel(options)).embed(text);
}

/** The runtime the loaded model runs on, or null before it loads. */
export async function runtimeUsed() {
  return loaded ? (await loaded).runtime : null;
}
