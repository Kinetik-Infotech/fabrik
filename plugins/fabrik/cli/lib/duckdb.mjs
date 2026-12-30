import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { cacheRoot, megabytes, platformName, untar } from "./embedding.mjs";

export const DUCKDB_VERSION = "2.0.1-r.1";

const npm = (name, version, bytes, integrity) => ({ name, version, bytes, integrity,
  tarball: `https://registry.npmjs.org/${name}/-/${name.replace(/^@[^/]+\//, "")}-${version}.tgz` });

export const DUCKDB_PACKAGES = [
  npm("@duckdb/node-api", DUCKDB_VERSION, 114627, "sha512-YAuAEZOgd511AZkXl0i3c7WFlTdIE6hEa5avih+fwJ+FYgkhgyis9IU7b++IEadT2+9tGRh8QZK9qALOtLwdXw=="),
  npm("@duckdb/node-bindings", DUCKDB_VERSION, 14216, "sha512-Na56IXKC/Rz7wE41VtTyPyX5Q+MtjYWPKcqOdK3kB2TcirUHVRHJUivmspiBP2ImWCnkX5Ko/rp+j5hw+ohdng=="),
  npm("detect-libc", "2.1.2", 7776, "sha512-Btj2BOOO83o3WyH59e8MgXsxEQVcarkUOpEYrubB0urwnN10yQ364rsiByU11nZlqWYZm05i/of7io4mzihBtQ=="),
];

export const DUCKDB_NATIVE = Object.fromEntries([
  ["darwin-arm64", 19779503, "sha512-QifZjrl3fev63wEIDpSNVdvClA0TdZ/4KAlBwmfdymdG57xPZihGak5PbHmT4IC4V7bgV6nzembJkz6qf/2gXQ=="],
  ["darwin-x64", 21813821, "sha512-aEHIDa/isgQLUzkxAbgOhsu4oE8IunLzBS+/90Jnxab892FQ1HJa+AcXTaoWrDZLPfhOA+HKniN68QK6ioZ1wA=="],
  ["linux-x64", 28487362, "sha512-BTVwKGQ1Np/CkOhNq5VNDJRJHKC6+XgVJ23wqjxviHDGdkeFmnfdCs6OzUADQ42BTKhnBzh+5bKQX1lB0gbo9A=="],
  ["linux-arm64", 26641854, "sha512-nJv2mDZo3BsGhEo/q+F4gh5Icc6ch3tYo8DvgNJNLPEiwiK8qvMds23uZG7i78uUV3n5VUxch1I0VqYsa/8ezQ=="],
  ["linux-x64-musl", 26743411, "sha512-PiEMFB3c3cH7Y1SwkTF749M/bOlzhBP/xlc/QwaHgKJPstNEfSWe8S3Q0XQrlbcYxokJJG83g3Q8EQVjnmbtkg=="],
  ["linux-arm64-musl", 24949987, "sha512-b4Lo5+ioDQDq+SghRTusUzAZh8FP1yM60Boe61Re0ffibhFGsh7tuIWiTuoARTDAH7uof3Yy4NYD1GCw/dpjPw=="],
  ["win32-x64", 20726172, "sha512-tIyo4NP52GhxRz5ReL9wy6JqcMNfsRr2mVOO40lsx9GB8jE1SRyXZEVFoIskQST8jTiSZV+ezLOPIof62Va/SA=="],
  ["win32-arm64", 19414053, "sha512-v22ziq/h3+mYkqY29EU5ej56wEh3I/wyEBFbDne0L0NmX+JF2y+1NTeZfJP23uT/CmrMqj0ehb4rBjMH+DSo/Q=="],
].map(([platform, bytes, integrity]) => [platform, npm(`@duckdb/node-bindings-${platform}`, DUCKDB_VERSION, bytes, integrity)]));

export function duckdbPlatform(platform = platformName()) {
  if (!platform.startsWith("linux-")) return platform;
  let glibc = true;
  try { glibc = Boolean(process.report?.getReport?.()?.header?.glibcVersionRuntime); } catch { glibc = true; }
  return glibc ? platform : `${platform}-musl`;
}

export function duckdbDownload(platform = duckdbPlatform()) {
  return DUCKDB_PACKAGES.reduce((n, p) => n + p.bytes, 0) + (DUCKDB_NATIVE[platform]?.bytes ?? 0);
}

const sri = bytes => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
const EVERY_FILE = { includes: () => true };

function inside(folder, path) {
  const full = resolve(folder, path);
  if (!full.startsWith(resolve(folder) + sep)) throw new Error(`${path} would be written outside ${folder}.`);
  return full;
}

export async function npmPackages(folder, packages, { fetcher = fetch, say = () => {}, what } = {}) {
  if (packages.every(p => existsSync(join(folder, "node_modules", ...p.name.split("/"), "package.json")))) return folder;
  const building = `${folder}.${process.pid}.${Date.now()}.partial`;
  rmSync(building, { recursive: true, force: true });
  try {
    say(`Downloading ${what}, ${megabytes(packages.reduce((n, p) => n + p.bytes, 0))}, once.`);
    for (const pkg of packages) {
      const res = await fetcher(pkg.tarball, { redirect: "follow" });
      if (!res.ok) throw new Error(`${pkg.name} ${pkg.version} could not be downloaded: ${pkg.tarball} answered ${res.status}.`);
      const tarball = Buffer.from(await res.arrayBuffer());
      if (sri(tarball) !== pkg.integrity) throw new Error(`${pkg.name} ${pkg.version} does not match npm's SHA-512 pinned for it, so nothing of it was kept.`);
      const into = join(building, "node_modules", ...pkg.name.split("/"));
      for (const [name, body] of untar(gunzipSync(tarball), EVERY_FILE)) {
        const file = inside(into, name);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, body);
      }
      if (!existsSync(join(into, "package.json"))) throw new Error(`${pkg.name} ${pkg.version} holds no package.json.`);
    }
    mkdirSync(dirname(folder), { recursive: true });
    rmSync(folder, { recursive: true, force: true });
    try { renameSync(building, folder); }
    catch (err) { if (!existsSync(folder)) throw err; }
  } finally {
    rmSync(building, { recursive: true, force: true });
  }
  return folder;
}

function packageIn(folder, name) {
  const load = createRequire(join(folder, "index.js")), decoding = join(dirname(load.resolve(name)), "vectors", "dataAccessors.js");
  if (existsSync(decoding)) load(decoding).textDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
  return load(name);
}

let loaded = null;
export function loadDuckDB({ env = process.env, fetcher = fetch, say = () => {}, platform = duckdbPlatform() } = {}) {
  loaded ??= (async () => {
    if (env.FABRIK_DUCKDB) {
      const given = resolve(env.FABRIK_DUCKDB);
      const own = existsSync(join(given, "package.json")) && JSON.parse(readFileSync(join(given, "package.json"), "utf8")).name === "@duckdb/node-api";
      return packageIn(given, own ? given : "@duckdb/node-api");
    }
    const native = DUCKDB_NATIVE[platform];
    if (!native) throw new Error(`DuckDB ${DUCKDB_VERSION} has no native build for ${platform}.`);
    const folder = await npmPackages(join(cacheRoot(env), "duckdb", `node-api-${DUCKDB_VERSION}-${platform}`), [...DUCKDB_PACKAGES, native],
      { fetcher, say, what: "DuckDB, which reads the copies of your systems" });
    return packageIn(folder, "@duckdb/node-api");
  })().catch(err => { loaded = null; throw err; });
  return loaded;
}

export const ident = name => `"${String(name).replaceAll('"', '""')}"`;
export const literal = text => `'${String(text).replaceAll("'", "''")}'`;
export const literals = list => `[${list.map(literal).join(", ")}]`;

export const sqlFile = name => readFileSync(fileURLToPath(new URL(`../sql/${name}`, import.meta.url)), "utf8");
export const statements = text => text.split(/;\s*$/m).map(s => s.split("\n").filter(l => !/^\s*--/.test(l)).join("\n").trim()).filter(Boolean);

function plain(value) {
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : String(value);
  if (Array.isArray(value)) return value.map(plain);
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  return value;
}

export async function openDatabase(options = {}) {
  const duckdb = await loadDuckDB(options);
  const env = options.env ?? process.env;
  const instance = await duckdb.DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  try { await connection.run("SET TimeZone = 'UTC'"); } catch { }
  const temporary = [];
  const db = {
    async all(sql, params) {
      const reader = await connection.runAndReadAll(sql, params?.length ? params : undefined);
      return reader.getRowObjectsJS().map(plain);
    },
    async run(sql, params) { await connection.run(sql, params?.length ? params : undefined); },
    async script(text, params) {
      const list = statements(text);
      let rows = [];
      for (const [i, sql] of list.entries()) rows = i === list.length - 1 ? await db.all(sql, params) : (await db.run(sql), []);
      return rows;
    },
    async readable(storage, bucket, paths) {
      if (!paths.length) return [];
      if (storage.local) return paths.map(p => storage.local(bucket, p));
      const signed = await storage.sign(bucket, paths);
      try {
        await db.run(`SET extension_directory = ${literal(join(cacheRoot(env), "duckdb", "extensions"))}`);
        await db.run("INSTALL httpfs; LOAD httpfs;");
        await db.all(`SELECT count(*) FROM parquet_metadata(${literal(signed[0])})`);
        return signed;
      } catch {
        const folder = mkdtempSync(join(tmpdir(), "fabrik-copies-"));
        temporary.push(folder);
        const out = [];
        for (const [i, path] of paths.entries()) {
          const file = join(folder, `${i}.parquet`);
          writeFileSync(file, await storage.download(bucket, path));
          out.push(file);
        }
        return out;
      }
    },
    close() {
      try { connection.closeSync?.() ?? connection.disconnectSync?.(); } catch { }
      try { instance.closeSync?.(); } catch { }
      for (const folder of temporary) rmSync(folder, { recursive: true, force: true });
    },
  };
  return db;
}

export const ROW_GROUP_SIZE = 10000;

export async function writeParquet(db, input, { date, key }, out) {
  let files = input;
  let folder = null;
  if (!input.length || typeof input[0] !== "string") {
    folder = mkdtempSync(join(tmpdir(), "fabrik-rows-"));
    files = [join(folder, "rows.jsonl")];
    writeFileSync(files[0], input.map(r => JSON.stringify(r)).join("\n") + "\n");
  }
  try {
    await db.run(`CREATE OR REPLACE TEMP TABLE parquet_rows AS SELECT * FROM read_json(${literals(files)}, format = 'newline_delimited', union_by_name = true)`);
    const columns = (await db.all("SELECT column_name FROM (DESCRIBE parquet_rows)")).map(c => c.column_name);
    const order = [date, key].filter(c => c && columns.includes(c)).map(ident);
    await db.run(`COPY (SELECT * FROM parquet_rows${order.length ? ` ORDER BY ${order.join(", ")}` : ""}) TO ${literal(out)} (FORMAT parquet, ROW_GROUP_SIZE ${ROW_GROUP_SIZE})`);
    const [span] = await db.all(`SELECT count(*) AS rows${date && columns.includes(date) ? `, max(${ident(date)})::VARCHAR AS newest, min(${ident(date)})::VARCHAR AS oldest` : ""} FROM parquet_rows`);
    await db.run("DROP TABLE parquet_rows");
    return { rows: span.rows, newest: span.newest ?? null, oldest: span.oldest ?? null };
  } finally {
    if (folder) rmSync(folder, { recursive: true, force: true });
  }
}
