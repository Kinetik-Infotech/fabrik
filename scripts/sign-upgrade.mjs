#!/usr/bin/env node
import process from "node:process";
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_KEY = resolve(homedir(), ".config/fabrik/upgrade-signing-key");
export const USAGE = `Usage: node scripts/sign-upgrade.mjs <upgrade file> [--key <private key file>] [--out <request file>]
       node scripts/sign-upgrade.mjs --beside <upgrade file> ... [--key <private key file>]
       node scripts/sign-upgrade.mjs --new-key [--key <private key file>]`;
const SERIES = { upgrades: "fabrik", "file-search-upgrades": "file_search" };

export const publicKeyOf = key => Buffer.from(key.export({ format: "jwk" }).x, "base64url").toString("base64");

export function newKey(file = DEFAULT_KEY) {
  if (existsSync(file)) throw new Error(`${file} is there already. A key file is never replaced.`);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(file, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600, flag: "wx" });
  try { chmodSync(file, 0o600); } catch {}
  return publicKeyOf(publicKey);
}

export function readKey(file = DEFAULT_KEY) {
  if (!existsSync(file)) throw new Error(`${file} holds no key. The signing key lives on the signer's computer only.`);
  const mode = statSync(file).mode & 0o777;
  if (process.platform !== "win32" && mode !== 0o600) throw new Error(`${file} has mode ${mode.toString(8)}. Make it readable by you alone first: chmod 600 ${file}`);
  const key = createPrivateKey(readFileSync(file));
  if (key.asymmetricKeyType !== "ed25519") throw new Error(`${file} is not an Ed25519 key.`);
  return key;
}

export const SIGNED_FILES = { "content.json": "content", "FUNCTIONS.sha256": "functions" };

export function signFile(path, key) {
  const file = resolve(path);
  const folder = SIGNED_FILES[basename(file)];
  if (!folder || basename(dirname(file)) !== folder) throw new Error(`${path} is not setup/content/content.json or setup/functions/FUNCTIONS.sha256.`);
  const bytes = readFileSync(file);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (Buffer.compare(Buffer.from(text, "utf8"), bytes) !== 0) throw new Error(`${path} does not read back as the same UTF-8 bytes.`);
  return sign(null, bytes, key).toString("base64");
}

export function signUpgrade(path, key) {
  const file = resolve(path);
  const series = SERIES[basename(dirname(file))];
  if (!series) throw new Error(`${path} is not in an upgrades/ or file-search-upgrades/ folder.`);
  const named = /^([0-9]{4})-([a-z0-9][a-z0-9-]*)\.sql$/.exec(basename(file));
  if (!named) throw new Error(`${basename(file)} is not named NNNN-<name>.sql.`);
  const bytes = readFileSync(file);
  const sql = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (Buffer.compare(Buffer.from(sql, "utf8"), bytes) !== 0) throw new Error(`${path} does not read back as the same UTF-8 bytes.`);
  const id = `${named[1]}-${named[2]}`;
  const first = /^-- ([0-9]{4}-[a-z0-9-]+)(?::|\s*$)/.exec(sql.split("\n", 1)[0]);
  if (first?.[1] !== id) throw new Error(`${path}'s first line must name the upgrade, as "-- ${id}".`);
  return { series, number: named[1], name: named[2], sql, signature: sign(null, bytes, key).toString("base64") };
}

function options(argv) {
  const out = { files: [] };
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i];
    if (word === "--new-key") out.newKey = true;
    else if (word === "--beside") out.beside = true;
    else if (word === "--key" || word === "--out") {
      if (argv[i + 1] === undefined) throw new Error(`${word} needs a value.`);
      out[word.slice(2)] = argv[++i];
    } else if (word.startsWith("--")) throw new Error(`${word} is not an option.`);
    else out.files.push(word);
  }
  return out;
}

export function main(argv, { say = line => process.stdout.write(`${line}\n`), fail = line => process.stderr.write(`${line}\n`) } = {}) {
  let o;
  try { o = options(argv); } catch (err) { fail(`${err.message}\n${USAGE}`); return 2; }
  try {
    const keyFile = resolve(o.key ?? DEFAULT_KEY);
    if (o.newKey) {
      if (o.files.length || o.out) throw new Error(USAGE);
      const pub = newKey(keyFile);
      fail(`The private key is in ${keyFile}, readable by you alone. Never commit it.`);
      say(pub);
      return 0;
    }
    if (o.beside) {
      if (!o.files.length || o.out) throw new Error(USAGE);
      const key = readKey(keyFile);
      for (const file of o.files) {
        const whole = Object.hasOwn(SIGNED_FILES, basename(file));
        const signature = whole ? signFile(file, key) : signUpgrade(file, key).signature;
        const sig = whole ? `${resolve(file)}.sig` : resolve(file).replace(/\.sql$/, ".sig");
        if (existsSync(sig) && readFileSync(sig, "utf8").trim() === signature) { fail(`${basename(sig)} is already there.`); continue; }
        writeFileSync(sig, `${signature}\n`);
        fail(`Signed ${basename(file)} into ${basename(sig)}.`);
      }
      return 0;
    }
    if (o.files.length !== 1) throw new Error(USAGE);
    const request = JSON.stringify(signUpgrade(o.files[0], readKey(keyFile))) + "\n";
    if (o.out) { writeFileSync(o.out, request, { flag: "wx" }); fail(`Signed ${basename(o.files[0])} into ${resolve(o.out)}.`); }
    else process.stdout.write(request);
    return 0;
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
