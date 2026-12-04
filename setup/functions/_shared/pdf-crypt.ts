// The key to a PDF locked with the standard security handler, as pdf.js's CipherTransformFactory (unpdf 1.8.1) works
// it out with no password given. pdf.js opens such a PDF when its user password is empty, as many e-signature and
// office programs leave it. pdf-guard.ts then decrypts each stream with the cipher this names before it counts what
// the stream unpacks to.
//
// The key is taken only when it passes the PDF's own check of the user password, as pdf.js takes it. A key worked out
// another way than pdf.js's fails that check, so the guard then refuses the PDF. It never counts a stream decrypted
// with a key pdf.js wouldn't use.
import { Buffer } from "node:buffer";
import { createCipheriv, createDecipheriv, createHash } from "node:crypto";

/** How one stream is decrypted: not at all, RC4, or AES-CBC with a 16- or 32-byte key and the IV in its first bytes. */
export type Cipher = { kind: "none" } | { kind: "rc4"; key: Uint8Array } | { kind: "aes"; key: Uint8Array };

/** A PDF's standard security handler, ready to give each stream's cipher. */
export interface Lock {
  /** The cipher for a stream of object num, generation gen, under crypt filter name, or the stream default. */
  cipher(num: number, gen: number, name?: string): Cipher;
  /** Whether a /Type /Metadata stream is encrypted. */
  encryptMetadata: boolean;
  /** The crypt filter name for an embedded file's stream. */
  embeddedFilter: string;
}

/** Why a PDF can't be opened: pdf.js asks for a password, or can't read the security handler. */
export class Locked extends Error {}
export class Unsupported extends Error {}

const PADDING = new Uint8Array([40, 191, 78, 94, 78, 117, 138, 65, 100, 0, 78, 86, 255, 250, 1, 8, 46, 46, 0, 182, 208, 104, 62, 128, 47, 12, 169, 254, 100, 83, 105, 122]);
const md5 = (...parts: Uint8Array[]) => { const h = createHash("md5"); for (const p of parts) h.update(p); return new Uint8Array(h.digest()); };
const sha = (bits: 256 | 384 | 512, data: Uint8Array) => new Uint8Array(createHash(`sha${bits}`).update(data).digest());
const bytes = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** RC4, as pdf.js's ARCFourCipher: the key schedule, then one byte of key stream for each byte. */
export class Rc4 {
  private s = new Uint8Array(256);
  private a = 0;
  private b = 0;
  constructor(key: Uint8Array) {
    for (let i = 0; i < 256; i++) this.s[i] = i;
    for (let i = 0, j = 0; i < 256; i++) {
      const t = this.s[i];
      j = (j + t + key[i % key.length]) & 0xff;
      this.s[i] = this.s[j];
      this.s[j] = t;
    }
  }
  apply(data: Uint8Array): Uint8Array {
    const out = new Uint8Array(data.length);
    let { a, b } = this;
    const s = this.s;
    for (let i = 0; i < data.length; i++) {
      a = (a + 1) & 0xff;
      const t = s[a];
      b = (b + t) & 0xff;
      s[a] = s[b];
      s[b] = t;
      out[i] = data[i] ^ s[(t + s[a]) & 0xff];
    }
    this.a = a;
    this.b = b;
    return out;
  }
}

/** AES-CBC decryption with no padding taken off, the IV given. */
export const aesDecipher = (key: Uint8Array, iv: Uint8Array) => {
  const d = createDecipheriv(key.length === 32 ? "aes-256-cbc" : "aes-128-cbc", key, iv);
  d.setAutoPadding(false);
  return d;
};

/** pdf.js's #n: the key for a V1 to V4 handler from the empty password, checked against /U, or null. */
function legacyKey(id: Uint8Array, owner: Uint8Array, user: Uint8Array, p: number, revision: number, keyBits: number, encryptMetadata: boolean): Uint8Array | null {
  const pBytes = new Uint8Array([p & 0xff, (p >> 8) & 0xff, (p >> 16) & 0xff, (p >>> 24) & 0xff]);
  const extra = revision >= 4 && !encryptMetadata ? new Uint8Array([255, 255, 255, 255]) : new Uint8Array(0);
  let hash = md5(PADDING, owner, pBytes, id, extra);
  const n = keyBits >> 3;
  if (revision >= 3) for (let i = 0; i < 50; i++) hash = md5(hash.subarray(0, n));
  const key = hash.subarray(0, n);
  let check: Uint8Array;
  if (revision >= 3) {
    check = new Rc4(key).apply(md5(PADDING, id));
    for (let i = 1; i <= 19; i++) check = new Rc4(key.map((k) => k ^ i)).apply(check);
  } else check = new Rc4(key).apply(PADDING);
  return check.every((x, i) => user[i] === x) ? key : null;
}

/** pdf.js's PDF20 hash, Algorithm 2.B, for the empty password and no owner bytes. */
function hash20(input: Uint8Array): Uint8Array {
  let k = sha(256, input).subarray(0, 32), e = new Uint8Array([0]), i = 0;
  while (i < 64 || e[e.length - 1] > i - 32) {
    const k1 = new Uint8Array(k.length * 64);
    for (let j = 0; j < 64; j++) k1.set(k, j * k.length);
    const c = createCipheriv("aes-128-cbc", k.subarray(0, 16), k.subarray(16, 32));
    c.setAutoPadding(false);
    e = new Uint8Array(Buffer.concat([c.update(k1), c.final()]));
    const remainder = e.subarray(0, 16).reduce((a, b) => a + b, 0) % 3;
    k = remainder === 0 ? sha(256, e) : remainder === 1 ? sha(384, e) : sha(512, e);
    i++;
  }
  return k.subarray(0, 32);
}

/** pdf.js's #t for the empty password: an AES-256 handler's key from /UE, once /U's check passes, or null. */
function aes256Key(revision: number, user: Uint8Array, userEncrypted: Uint8Array): Uint8Array | null {
  const validationSalt = user.subarray(32, 40), keySalt = user.subarray(40, 48);
  const hash = (input: Uint8Array) => revision === 6 ? hash20(input) : sha(256, input);
  if (!same(hash(validationSalt), user.subarray(0, 32))) return null;
  const d = aesDecipher(hash(keySalt), new Uint8Array(16));
  return new Uint8Array(Buffer.concat([d.update(userEncrypted), d.final()]));
}

type Get = (key: string) => unknown;
const isName = (v: unknown): v is { name: string } => typeof v === "object" && v !== null && "name" in v;
const str = (v: unknown) => { if (typeof v === "object" && v !== null && "str" in v) return bytes((v as { str: string }).str); throw new Unsupported(); };
const map = (v: unknown): Map<string, unknown> | null => v instanceof Map ? v : null;

/** The handler's key and ciphers, as pdf.js's CipherTransformFactory sets them up with no password. They come from
 * the encryption dictionary, each value direct, and the first string of the trailer's /ID. */
export function openLock(dict: Map<string, unknown>, fileId: string): Lock {
  const get: Get = (k) => dict.get(k);
  if (!isName(get("Filter")) || (get("Filter") as { name: string }).name !== "Standard") throw new Unsupported();
  const v = get("V");
  if (v !== 1 && v !== 2 && v !== 4 && v !== 5) throw new Unsupported();
  let keyBits = get("Length") as number | undefined;
  const cf = map(get("CF"));
  const stmf = v >= 4 ? (get("StmF") ?? { name: "Identity" }) : { name: "Identity" };
  const strf = v >= 4 ? (get("StrF") ?? { name: "Identity" }) : { name: "Identity" };
  const eff = v >= 4 ? (get("EFF") ?? stmf) : stmf;
  if (!isName(stmf) || !isName(strf) || !isName(eff)) throw new Unsupported();
  if (!keyBits) {
    if (v <= 3) keyBits = 40;
    else {
      const filter = cf ? map(cf.get(stmf.name)) : null;
      keyBits = (filter?.get("Length") as number | undefined) || 128;
      if (keyBits < 40) keyBits <<= 3;
    }
  }
  if (!Number.isInteger(keyBits) || keyBits < 40 || keyBits % 8 !== 0) throw new Unsupported();
  const owner = str(get("O")).subarray(0, 32), userFull = str(get("U")), user = userFull.subarray(0, 32);
  const p = get("P"), revision = get("R");
  if (typeof p !== "number" || typeof revision !== "number") throw new Unsupported();
  const encryptMetadata = (v === 4 || v === 5) && get("EncryptMetadata") !== false;
  let key: Uint8Array | null;
  if (v !== 5) key = legacyKey(bytes(fileId), owner, user, p, revision, keyBits, encryptMetadata);
  else key = aes256Key(revision, userFull.subarray(0, 48), str(get("UE")));
  if (!key) {
    // pdf.js opens a PDF whose streams and strings aren't encrypted, with an attachment locked behind EFOpen.
    const authEvent = cf ? map(cf.get(eff.name))?.get("AuthEvent") : undefined;
    if (v >= 4 && stmf.name === "Identity" && strf.name === "Identity" && isName(authEvent) && authEvent.name === "EFOpen") {
      return { cipher: () => ({ kind: "none" }), encryptMetadata, embeddedFilter: eff.name };
    }
    throw new Locked();
  }
  if (v === 4 && key.length < 16) { const padded = new Uint8Array(16); padded.set(key); key = padded; }
  const fileKey = key;
  // pdf.js's AES256Cipher lays its key into a 240-byte schedule and expands it from byte 32: a shorter key, such as a
  // V4 handler's 16 bytes under AESV3, is padded with zeros, and a longer one is cut at 32.
  const key256 = new Uint8Array(32);
  key256.set(fileKey.subarray(0, 32));
  const objectKey = (num: number, gen: number, aes: boolean) => {
    const salt = aes ? new Uint8Array([0x73, 0x41, 0x6c, 0x54]) : new Uint8Array(0);
    const n = new Uint8Array([num & 0xff, (num >> 8) & 0xff, (num >> 16) & 0xff, gen & 0xff, (gen >> 8) & 0xff]);
    return md5(fileKey, n, salt).subarray(0, Math.min(fileKey.length + 5, 16));
  };
  return {
    encryptMetadata,
    embeddedFilter: eff.name,
    cipher(num, gen, name) {
      if (v !== 4 && v !== 5) return { kind: "rc4", key: objectKey(num, gen, false) };
      const filter = name ?? stmf.name;
      const method = cf ? map(cf.get(filter))?.get("CFM") : undefined;
      if (!method || (isName(method) && method.name === "None")) return { kind: "none" };
      if (!isName(method)) throw new Unsupported();
      if (v === 5) return { kind: "aes", key: key256 };
      if (method.name === "V2") return { kind: "rc4", key: objectKey(num, gen, false) };
      if (method.name === "AESV2") return { kind: "aes", key: objectKey(num, gen, true) };
      if (method.name === "AESV3") return { kind: "aes", key: key256 };
      throw new Unsupported();
    },
  };
}
