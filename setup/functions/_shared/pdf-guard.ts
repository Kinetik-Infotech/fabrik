// How much a PDF unpacks to, counted before pdf.js opens it. A PDF's streams can be compressed. A stream of a few
// kilobytes can unpack to gigabytes, and pdf.js holds them in memory while it reads the text. checkPdf finds every
// stream pdf.js could decode while it reads text. It decodes each one as pdf.js would and counts the bytes each filter
// gives, then drops them. It refuses the PDF when the count passes the cap, or when it can't count a stream pdf.js
// would decode.
//
// Any difference between how checkPdf and pdf.js read a file is a way past the cap. So the lexer, the parser and the
// decoders below are ports of pdf.js's own (unpdf 1.8.1), rewritten to count instead of keep. Where checkPdf still
// can't follow pdf.js, it counts more than pdf.js would, or refuses the PDF.
//
// Every object in the file is read, stream data included, since pdf.js reads an object wherever the xref points. A
// dictionary followed by a stream keyword that the scan didn't read as an object makes the PDF refused.
//
// pdf.js passes over a picture when it reads text. A stream marked /Subtype /Image isn't counted when each reference
// to it is an /XObject entry. A reference from another picture's own dictionary, such as its /SMask, is passed over
// too. Reached any other way, such as a font's /FontFile, it is counted. Every picture is counted when a Type3
// font's glyphs draw pictures, since pdf.js draws those glyphs. An object checkPdf can't parse refuses the PDF, since
// pdf.js may read it and follow references this can't see.
//
// Each decoder reads on to the end of the file rather than stopping at the stream's /Length, so it never stops
// before pdf.js would.
//
// A PDF locked with the standard security handler is read as pdf.js reads it with no password. pdf-crypt.ts works out
// the key from the empty password, and each stream is decrypted before its filters are counted. A PDF whose password
// isn't empty is refused, since pdf.js can't open it either.

/** The most bytes a PDF's streams may unpack to, every filter's output counted. pdf.js holds about four times this in
 * memory while it reads the text. */
export const PDF_UNPACKED_BYTES = 32 * 1024 * 1024;

/** A file whose text isn't read, and why: too large once unpacked, locked, or built so its size can't be counted. */
export class NotRead extends Error {}
/** Syntax this port can't read. pdf.js may read it differently, so checkPdf then refuses the PDF. */
class Unreadable extends Error {}

const LOCKED = "The PDF is locked with a password, so its text isn't read.";
const UNCOUNTED = "The PDF is built in a way whose unpacked size can't be counted, so its text isn't read.";
const tooLarge = (most: number) => `The PDF unpacks to over ${most / 1024 / 1024} MB.`;

import { Locked, type Lock, openLock, Rc4, aesDecipher, Unsupported } from "./pdf-crypt.ts";

// ---- PDF syntax, as pdf.js's Lexer and Parser read it ----

/** pdf.js's character classes: 1 for whitespace, 2 for a delimiter. */
const SPECIAL = new Uint8Array(256);
for (const c of [0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]) SPECIAL[c] = 1;
for (const c of [0x25, 0x28, 0x29, 0x2f, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d]) SPECIAL[c] = 2;
const regular = (c: number | undefined) => c !== undefined && SPECIAL[c] === 0;
const digit = (c: number | undefined) => c !== undefined && c >= 0x30 && c <= 0x39;

type Ref = { ref: number; gen: number };
type Name = { name: string };
type Cmd = { cmd: string };
type Str = { str: string };
const EOF = { eof: true } as const;
type Value = number | boolean | null | Str | Name | Cmd | Ref | typeof EOF | Value[] | Map<string, Value>;

const isName = (v: unknown, ...names: string[]): v is Name =>
  typeof v === "object" && v !== null && "name" in v && (names.length === 0 || names.includes((v as Name).name));
const isRef = (v: unknown): v is Ref => typeof v === "object" && v !== null && "ref" in v;
const isCmd = (v: unknown, cmd: string): boolean => typeof v === "object" && v !== null && "cmd" in v && (v as Cmd).cmd === cmd;
const hexDigit = (c: number) => c >= 0x30 && c <= 0x39 ? c & 15 : (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66) ? (c & 15) + 9 : -1;

/** pdf.js's Lexer: one token at a time from b, between pos and end. */
class Lexer {
  pos: number;
  /** Where the last token began. */
  start = 0;
  constructor(readonly b: Uint8Array, at: number, readonly end = b.length) { this.pos = at; }
  get cur(): number { return this.pos < this.end ? this.b[this.pos] : -1; }
  next(): number { if (this.pos < this.end) this.pos++; return this.cur; }
  peek(): number { return this.pos + 1 < this.end ? this.b[this.pos + 1] : -1; }

  token(): Value {
    let comment = false, c = this.cur;
    for (;;) {
      if (c < 0) { this.start = this.pos; return EOF; }
      if (comment) { if (c === 0x0a || c === 0x0d) comment = false; }
      else if (c === 0x25) comment = true;
      else if (SPECIAL[c] !== 1) break;
      c = this.next();
    }
    this.start = this.pos;
    switch (c) {
      case 0x30: case 0x31: case 0x32: case 0x33: case 0x34: case 0x35: case 0x36: case 0x37: case 0x38: case 0x39:
      case 0x2b: case 0x2d: case 0x2e: return this.number();
      case 0x28: return this.string();
      case 0x2f: return this.name();
      case 0x5b: this.next(); return { cmd: "[" };
      case 0x5d: this.next(); return { cmd: "]" };
      case 0x3c: c = this.next(); if (c === 0x3c) { this.next(); return { cmd: "<<" }; } return this.hex();
      case 0x3e: c = this.next(); if (c === 0x3e) { this.next(); return { cmd: ">>" }; } return { cmd: ">" };
      case 0x7b: this.next(); return { cmd: "{" };
      case 0x7d: this.next(); return { cmd: "}" };
      case 0x29: this.next(); throw new Unreadable();
    }
    let word = String.fromCharCode(c);
    if (c < 0x20 || c > 0x7f) {
      const p = this.peek();
      if (p >= 0x20 && p <= 0x7f) { this.next(); return { cmd: word }; }
    }
    while ((c = this.next()) >= 0 && SPECIAL[c] === 0) {
      if (word.length === 128) throw new Unreadable();
      word += String.fromCharCode(c);
    }
    return word === "true" ? true : word === "false" ? false : word === "null" ? null : { cmd: word };
  }

  /** A number as pdf.js reads it: it stops at the first character that can't continue one, so 0R is 0 then R. */
  number(): number {
    let c = this.cur, divideBy = 0, sign = 1;
    if (c === 0x2d) { sign = -1; c = this.next(); if (c === 0x2d) c = this.next(); }
    else if (c === 0x2b) c = this.next();
    if (c === 0x0a || c === 0x0d) do c = this.next(); while (c === 0x0a || c === 0x0d);
    if (c === 0x2e) { divideBy = 10; c = this.next(); }
    if (c < 0x30 || c > 0x39) {
      if (c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a || c === 0x28 || c === 0x3c || c === -1) return 0;
      throw new Unreadable();
    }
    let base = c - 0x30;
    while ((c = this.next()) >= 0) {
      if (c >= 0x30 && c <= 0x39) { if (divideBy !== 0) divideBy *= 10; base = base * 10 + (c - 0x30); }
      else if (c === 0x2e) { if (divideBy === 0) divideBy = 1; else break; }
      else if (c !== 0x2d) break;
    }
    if (divideBy !== 0) base /= divideBy;
    return sign * base;
  }

  /** A literal string, as pdf.js's getString reads it: parentheses balance, and a backslash escapes the next character,
   * up to three octal digits or a line break. An open string ends at the end. Its bytes are kept one character each,
   * for the encryption dictionary's /O, /U, /OE and /UE and the trailer's /ID. */
  string(): Str {
    let depth = 1, c = this.next(), out = "";
    const ESCAPES: Record<number, string> = { 0x6e: "\n", 0x72: "\r", 0x74: "\t", 0x62: "\b", 0x66: "\f", 0x5c: "\\", 0x28: "(", 0x29: ")" };
    const octal = (x: number) => x >= 0x30 && x <= 0x37;
    for (;;) {
      let buffered = false;
      if (c < 0) break;
      if (c === 0x28) { depth++; out += "("; }
      else if (c === 0x29) { if (--depth === 0) { this.next(); break; } out += ")"; }
      else if (c === 0x5c) {
        c = this.next();
        if (c < 0) break;
        if (c in ESCAPES) out += ESCAPES[c];
        else if (octal(c)) {
          let x = c & 0x0f;
          c = this.next();
          buffered = true;
          if (octal(c)) {
            x = (x << 3) + (c & 0x0f);
            c = this.next();
            if (octal(c)) { buffered = false; x = (x << 3) + (c & 0x0f); }
          }
          out += String.fromCharCode(x & 0xff);
        } else if (c === 0x0d) { if (this.peek() === 0x0a) this.next(); }
        else if (c !== 0x0a) out += String.fromCharCode(c);
      } else out += String.fromCharCode(c);
      if (!buffered) c = this.next();
    }
    return { str: out };
  }

  name(): Name {
    let name = "", c: number;
    while ((c = this.next()) >= 0 && SPECIAL[c] === 0) {
      if (c !== 0x23) { name += String.fromCharCode(c); continue; }
      c = this.next();
      if (c >= 0 && SPECIAL[c] !== 0) { name += "#"; break; }
      const high = hexDigit(c);
      if (high === -1) { name += "#" + String.fromCharCode(c); continue; }
      const first = c;
      c = this.next();
      const low = hexDigit(c);
      if (low === -1) {
        name += "#" + String.fromCharCode(first);
        if (c < 0 || SPECIAL[c] !== 0) break;
        name += String.fromCharCode(c);
        continue;
      }
      name += String.fromCharCode((high << 4) | low);
    }
    return { name };
  }

  /** A hex string, as pdf.js's getHexString reads it: whitespace and other characters skipped, an odd digit last
   * taken as its high half. */
  hex(): Str {
    let c = this.cur, high = -1, out = "";
    for (;;) {
      if (c < 0) break;
      if (c === 0x3e) { this.next(); break; }
      if (SPECIAL[c] !== 1) {
        const d = hexDigit(c);
        if (d !== -1) { if (high === -1) high = d; else { out += String.fromCharCode((high << 4) | d); high = -1; } }
      }
      c = this.next();
    }
    if (high !== -1) out += String.fromCharCode(high << 4);
    return { str: out };
  }

  /** Moves past the end of the current line, as pdf.js does after a stream keyword. */
  skipToNextLine() {
    let c = this.cur;
    while (c >= 0) {
      if (c === 0x0d) { if (this.next() === 0x0a) this.next(); break; }
      if (c === 0x0a) { this.next(); break; }
      c = this.next();
    }
  }
}

/** pdf.js's Parser, with its two tokens of lookahead. */
class Parser {
  buf1: Value;
  buf2: Value;
  buf2At: number;
  /** The object just read is a dictionary followed by a stream keyword, which starts at buf2At. */
  stream = false;
  constructor(readonly lexer: Lexer, readonly recovery = false) {
    this.buf1 = lexer.token();
    this.buf2 = lexer.token();
    this.buf2At = lexer.start;
  }
  shift() { this.buf1 = this.buf2; this.buf2 = this.lexer.token(); this.buf2At = this.lexer.start; }

  object(depth = 0): Value {
    if (depth > 500) throw new Unreadable();
    const t = this.buf1;
    this.shift();
    if (typeof t === "object" && t !== null && "cmd" in t) {
      if (t.cmd === "BI") throw new Unreadable();
      if (t.cmd === "[") {
        const list: Value[] = [];
        while (!isCmd(this.buf1, "]") && this.buf1 !== EOF) list.push(this.object(depth + 1));
        if (this.buf1 === EOF) { if (this.recovery) return list; throw new Unreadable(); }
        this.shift();
        return list;
      }
      if (t.cmd === "<<") {
        const dict = new Map<string, Value>();
        while (!isCmd(this.buf1, ">>") && this.buf1 !== EOF) {
          // pdf.js passes over a key that isn't a name, one token at a time.
          if (!isName(this.buf1)) { this.shift(); continue; }
          const key = this.buf1.name;
          this.shift();
          if ((this.buf1 as Value) === EOF) break;
          dict.set(key, this.object(depth + 1));
        }
        if (this.buf1 === EOF) { if (this.recovery) return dict; throw new Unreadable(); }
        if (isCmd(this.buf2, "stream")) {
          // pdf.js reads a stream nested in another object too, where this doesn't follow it.
          if (depth > 0) throw new NotRead(UNCOUNTED);
          this.stream = true;
          return dict;
        }
        this.shift();
        return dict;
      }
      return t;
    }
    if (Number.isInteger(t)) {
      if (Number.isInteger(this.buf1) && isCmd(this.buf2, "R")) {
        const ref = { ref: t as number, gen: this.buf1 as number };
        this.shift();
        this.shift();
        return ref;
      }
    }
    return t;
  }
}

// ---- Decoders, ported from pdf.js's, counting what they give ----

type Count = (n: number) => void;
interface Source { getByte(): number; peekByte(): number; getBytes(n: number): Uint8Array }
const NONE: Uint8Array = new Uint8Array(0);
const join = (parts: Uint8Array[]) => {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

/** The file's own bytes from a stream's data on, to the end of the file. */
class Raw implements Source {
  constructor(readonly b: Uint8Array, public pos: number) {}
  getByte() { return this.pos < this.b.length ? this.b[this.pos++] : -1; }
  peekByte() { return this.pos < this.b.length ? this.b[this.pos] : -1; }
  getBytes(n: number) { const end = Math.min(this.b.length, this.pos + n); const out = this.b.subarray(this.pos, end); this.pos = end; return out; }
}
/** What pdf.js gives for a filter whose setup failed: nothing. */
const EMPTY: Source = { getByte: () => -1, peekByte: () => -1, getBytes: () => NONE };

/** Gives the bytes of src one block at a time, through f. Decrypted bytes are as many as the encrypted ones, so they
 * aren't counted. */
class Through implements Source {
  private chunk: Uint8Array = NONE;
  private at = 0;
  private done = false;
  constructor(readonly src: Source, readonly f: (b: Uint8Array) => Uint8Array) {}
  private ready() {
    while (this.at >= this.chunk.length && !this.done) {
      const b = this.src.getBytes(65536);
      if (!b.length) { this.done = true; break; }
      this.chunk = this.f(b);
      this.at = 0;
    }
    return this.at < this.chunk.length;
  }
  getByte() { return this.ready() ? this.chunk[this.at++] : -1; }
  peekByte() { return this.ready() ? this.chunk[this.at] : -1; }
  getBytes(n: number) {
    const parts: Uint8Array[] = [];
    let got = 0;
    while (got < n && this.ready()) {
      const take = Math.min(n - got, this.chunk.length - this.at);
      parts.push(this.chunk.subarray(this.at, this.at + take));
      this.at += take;
      got += take;
    }
    return parts.length ? join(parts) : NONE;
  }
}

/** A stream's data decrypted as pdf.js's DecryptStream decrypts it: RC4 throughout, or AES-CBC with the IV in the
 * first 16 bytes. */
function decrypted(src: Source, cipher: ReturnType<Lock["cipher"]>): Source {
  if (cipher.kind === "none") return src;
  if (cipher.kind === "rc4") { const rc4 = new Rc4(cipher.key); return new Through(src, (b) => rc4.apply(b)); }
  const iv = src.getBytes(16);
  if (iv.length < 16) return EMPTY;
  const d = aesDecipher(cipher.key, iv);
  return new Through(src, (b) => new Uint8Array(d.update(b)));
}

/** pdf.js's DecodeStream, except that what has been read is dropped once the next filter takes it. */
abstract class Decoder implements Source {
  eof = false;
  private queue: Uint8Array[] = [];
  private chunk: Uint8Array = NONE;
  private at = 0;
  constructor(readonly src: Source, readonly count: Count) {}
  protected abstract readBlock(): void;
  /** Gives bytes on, counting them. */
  protected emit(b: Uint8Array) { if (b.length) { this.count(b.length); this.queue.push(b); } }
  /** Gives bytes on that were counted already. */
  protected pass(b: Uint8Array) { if (b.length) this.queue.push(b); }
  private ready(): boolean {
    while (this.at >= this.chunk.length) {
      if (this.queue.length) { this.chunk = this.queue.shift()!; this.at = 0; continue; }
      if (this.eof) return false;
      this.readBlock();
    }
    return true;
  }
  getByte() { return this.ready() ? this.chunk[this.at++] : -1; }
  peekByte() { return this.ready() ? this.chunk[this.at] : -1; }
  getBytes(n: number) {
    const parts: Uint8Array[] = [];
    let got = 0;
    while (got < n && this.ready()) {
      const take = Math.min(n - got, this.chunk.length - this.at);
      parts.push(this.chunk.subarray(this.at, this.at + take));
      this.at += take;
      got += take;
    }
    return parts.length ? join(parts) : NONE;
  }
}

/** An error in the data, where pdf.js's decoder throws and stops. */
class BadData extends Error {}

const CODE_ORDER = new Int32Array([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);
const LENGTHS = new Int32Array([3, 4, 5, 6, 7, 8, 9, 10, 65547, 65549, 65551, 65553, 131091, 131095, 131099, 131103, 196643, 196651, 196659, 196667, 262211, 262227, 262243, 262259, 327811, 327843, 327875, 327907, 258, 258, 258]);
const DISTANCES = new Int32Array([1, 2, 3, 4, 65541, 65543, 131081, 131085, 196625, 196633, 262177, 262193, 327745, 327777, 393345, 393409, 459009, 459137, 524801, 525057, 590849, 591361, 657409, 658433, 724993, 727041, 794625, 798721, 868353, 876545]);
type Table = [Int32Array, number];
function huffman(lengths: Uint8Array): Table {
  const n = lengths.length;
  let most = 0;
  for (let i = 0; i < n; ++i) if (lengths[i] > most) most = lengths[i];
  const size = 1 << most, codes = new Int32Array(size);
  for (let len = 1, code = 0, skip = 2; len <= most; ++len, code <<= 1, skip <<= 1) {
    for (let val = 0; val < n; ++val) {
      if (lengths[val] !== len) continue;
      let reversed = 0, t = code;
      for (let i = 0; i < len; ++i) { reversed = (reversed << 1) | (t & 1); t >>= 1; }
      for (let i = reversed; i < size; i += skip) codes[i] = (len << 16) | val;
      ++code;
    }
  }
  return [codes, most];
}
const FIXED_LITERALS = huffman(Uint8Array.from({ length: 288 }, (_, i) => i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8));
const FIXED_DISTANCES = huffman(new Uint8Array(32).fill(5));

/** pdf.js's FlateStream. It keeps going where zlib would stop, such as a distance back past the start, which gives 0. */
class Flate extends Decoder {
  private codeSize = 0;
  private codeBuf = 0;
  private window = new Uint8Array(65536);
  private written = 0;
  private out = new Uint8Array(65536);
  private outLength = 0;
  constructor(src: Source, count: Count) {
    super(src, count);
    const cmf = src.getByte(), flg = src.getByte();
    if (cmf === -1 || flg === -1 || (cmf & 15) !== 8 || ((cmf << 8) + flg) % 31 !== 0 || flg & 32) throw new BadData();
  }
  private put(byte: number) {
    this.window[this.written++ & 65535] = byte;
    this.out[this.outLength++] = byte;
    if (this.outLength === this.out.length) this.flush();
  }
  private flush() { if (this.outLength) { this.emit(this.out.slice(0, this.outLength)); this.outLength = 0; } }
  private getBits(n: number): number {
    let size = this.codeSize, buf = this.codeBuf, b: number;
    while (size < n) {
      if ((b = this.src.getByte()) === -1) throw new BadData();
      buf |= b << size;
      size += 8;
    }
    b = buf & ((1 << n) - 1);
    this.codeBuf = buf >> n;
    this.codeSize = size -= n;
    return b;
  }
  private getCode([codes, most]: Table): number {
    let size = this.codeSize, buf = this.codeBuf, b: number;
    while (size < most && (b = this.src.getByte()) !== -1) { buf |= b << size; size += 8; }
    const code = codes[buf & ((1 << most) - 1)], len = code >> 16, val = code & 0xffff;
    if (len < 1 || size < len) throw new BadData();
    this.codeBuf = buf >> len;
    this.codeSize = size - len;
    return val;
  }
  protected readBlock() {
    let hdr: number;
    try { hdr = this.getBits(3); } catch (e) { if (e instanceof NotRead) throw e; this.eof = true; return; }
    if (hdr & 1) this.eof = true;
    hdr >>= 1;
    if (hdr === 0) {
      const b = [this.src.getByte(), this.src.getByte(), this.src.getByte(), this.src.getByte()];
      if (b.includes(-1)) { this.eof = true; return; }
      const len = b[0] | (b[1] << 8), check = b[2] | (b[3] << 8);
      if (check !== (~len & 0xffff) && (len !== 0 || check !== 0)) throw new BadData();
      this.codeBuf = 0;
      this.codeSize = 0;
      if (len === 0) { if (this.src.peekByte() === -1) this.eof = true; return; }
      const data = this.src.getBytes(len);
      for (const byte of data) this.window[this.written++ & 65535] = byte;
      this.emit(data.slice());
      if (data.length < len) this.eof = true;
      return;
    }
    let literals: Table, distances: Table;
    if (hdr === 1) { literals = FIXED_LITERALS; distances = FIXED_DISTANCES; }
    else if (hdr === 2) {
      const numLiterals = this.getBits(5) + 257, numDistances = this.getBits(5) + 1, numCodes = this.getBits(4) + 4;
      const codeLengths = new Uint8Array(CODE_ORDER.length);
      for (let i = 0; i < numCodes; ++i) codeLengths[CODE_ORDER[i]] = this.getBits(3);
      const codeTable = huffman(codeLengths);
      const total = numLiterals + numDistances, lengths = new Uint8Array(total);
      let prev = 0, i = 0;
      while (i < total) {
        const code = this.getCode(codeTable);
        let bits: number, base: number, what: number;
        if (code === 16) { bits = 2; base = 3; what = prev; }
        else if (code === 17) { bits = 3; base = 3; what = prev = 0; }
        else if (code === 18) { bits = 7; base = 11; what = prev = 0; }
        else { lengths[i++] = prev = code; continue; }
        let repeat = this.getBits(bits) + base;
        while (repeat-- > 0) lengths[i++] = what;
      }
      literals = huffman(lengths.subarray(0, numLiterals));
      distances = huffman(lengths.subarray(numLiterals, total));
    } else throw new BadData();
    try {
      for (;;) {
        let code = this.getCode(literals);
        if (code < 256) { this.put(code); continue; }
        if (code === 256) return;
        code = LENGTHS[code - 257];
        let extra = code >> 16;
        if (extra > 0) extra = this.getBits(extra);
        const len = (code & 0xffff) + extra;
        code = DISTANCES[this.getCode(distances)];
        extra = code >> 16;
        if (extra > 0) extra = this.getBits(extra);
        const dist = (code & 0xffff) + extra;
        for (let k = 0; k < len; ++k) {
          const from = this.written - dist;
          this.put(dist === 0 || from < 0 ? 0 : this.window[from & 65535]);
        }
      }
    } finally { this.flush(); }
  }
}

/** pdf.js's LZWStream, codes of 9 to 12 bits. */
class Lzw extends Decoder {
  private cached = 0;
  private bitsCached = 0;
  private codeLength = 9;
  private nextCode = 258;
  private values = new Uint8Array(4096);
  private lengths = new Uint16Array(4096);
  private prevs = new Uint16Array(4096);
  private seq = new Uint8Array(4096);
  private seqLength = 0;
  private prevCode = 0;
  private done = false;
  constructor(src: Source, count: Count, readonly earlyChange: number) {
    super(src, count);
    for (let i = 0; i < 256; ++i) { this.values[i] = i; this.lengths[i] = 1; }
  }
  private readBits(n: number): number | null {
    let bits = this.bitsCached, cached = this.cached;
    while (bits < n) {
      const b = this.src.getByte();
      if (b === -1) { this.eof = true; return null; }
      cached = (cached << 8) | b;
      bits += 8;
    }
    this.bitsCached = bits -= n;
    this.cached = cached;
    return (cached >>> bits) & ((1 << n) - 1);
  }
  protected readBlock() {
    if (this.done) { this.eof = true; return; }
    const out: number[] = [];
    const { values, lengths, prevs, seq } = this;
    for (let i = 0; i < 512; i++) {
      const code = this.readBits(this.codeLength) as number;
      const hasPrev = this.seqLength > 0;
      if (code < 256) { seq[0] = code; this.seqLength = 1; }
      else if (code >= 258) {
        if (code < this.nextCode) {
          this.seqLength = lengths[code];
          for (let j = this.seqLength - 1, q = code; j >= 0; j--) { seq[j] = values[q]; q = prevs[q]; }
        } else seq[this.seqLength++] = seq[0];
      } else if (code === 256) { this.codeLength = 9; this.nextCode = 258; this.seqLength = 0; continue; }
      else { this.eof = true; this.done = true; break; }
      if (hasPrev) {
        const next = this.nextCode;
        prevs[next] = this.prevCode;
        lengths[next] = lengths[this.prevCode] + 1;
        values[next] = seq[0];
        this.nextCode = next + 1;
        const e = this.nextCode + this.earlyChange;
        this.codeLength = e & (e - 1) ? this.codeLength : Math.min(Math.log(e) / 0.6931471805599453 + 1, 12) | 0;
      }
      this.prevCode = code;
      for (let j = 0; j < this.seqLength; j++) out.push(seq[j]);
      if (out.length >= 65536) this.emit(Uint8Array.from(out.splice(0)));
    }
    this.emit(Uint8Array.from(out));
  }
}

class RunLength extends Decoder {
  protected readBlock() {
    const head = this.src.getBytes(2);
    if (head.length < 2 || head[0] === 128) { this.eof = true; return; }
    const n = head[0];
    if (n < 128) this.emit(join([Uint8Array.of(head[1]), n > 0 ? this.src.getBytes(n).slice() : NONE]));
    else this.emit(new Uint8Array(257 - n).fill(head[1]));
  }
}

class AsciiHex extends Decoder {
  private first = -1;
  protected readBlock() {
    const data = this.src.getBytes(8000);
    if (!data.length) { this.eof = true; return; }
    const out: number[] = [];
    for (const c of data) {
      let d: number;
      if (c >= 0x30 && c <= 0x39) d = c & 15;
      else if ((c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66)) d = (c & 15) + 9;
      else if (c === 0x3e) { this.eof = true; break; }
      else continue;
      if (this.first < 0) this.first = d;
      else { out.push((this.first << 4) | d); this.first = -1; }
    }
    if (this.first >= 0 && this.eof) { out.push(this.first << 4); this.first = -1; }
    this.emit(Uint8Array.from(out));
  }
}

/** pdf.js's Ascii85Stream: any byte but its four whitespace characters is a digit. */
class Ascii85 extends Decoder {
  protected readBlock() {
    const white = (c: number) => c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a;
    let c = this.src.getByte();
    while (white(c)) c = this.src.getByte();
    if (c === -1 || c === 0x7e) { this.eof = true; return; }
    if (c === 0x7a) { this.emit(new Uint8Array(4)); return; }
    const group = new Uint8Array(5);
    group[0] = c;
    let i: number;
    for (i = 1; i < 5; ++i) {
      c = this.src.getByte();
      while (white(c)) c = this.src.getByte();
      group[i] = c;
      if (c === -1 || c === 0x7e) break;
    }
    if (i < 5) { group.fill(0x75, i, 5); this.eof = true; }
    let n = 0;
    for (let k = 0; k < 5; ++k) n = n * 85 + (group[k] - 33);
    const out = new Uint8Array(4);
    for (let k = 3; k >= 0; --k) { out[k] = n & 255; n >>= 8; }
    this.emit(out.subarray(0, i - 1).slice());
  }
}

/** pdf.js's PredictorStream. Each row it gives is as long as /Columns says, whatever it reads. */
class Predictor extends Decoder {
  private prev: Uint8Array;
  constructor(src: Source, count: Count, readonly kind: number, readonly colors: number, readonly bits: number,
    readonly columns: number, readonly pixBytes: number, readonly rowBytes: number) {
    super(src, count);
    this.prev = new Uint8Array(rowBytes);
  }
  protected readBlock() { if (this.kind === 2) this.tiff(); else this.png(); }
  private tiff() {
    const e = this.rowBytes, bits = this.bits, colors = this.colors;
    // pdf.js makes room for the row before it reads.
    this.count(e);
    const a = this.src.getBytes(e) as unknown as number[];
    this.eof = !a.length;
    if (this.eof) return;
    const n = new Uint8Array(e);
    let inbuf = 0, outbuf = 0, inbits = 0, outbits = 0, u = 0, d: number;
    if (bits === 1 && colors === 1) {
      for (d = 0; d < e; ++d) {
        let c = a[d] ^ inbuf;
        c ^= c >> 1; c ^= c >> 2; c ^= c >> 4;
        inbuf = (c & 1) << 7;
        n[u++] = c;
      }
    } else if (bits === 8) {
      for (d = 0; d < colors; ++d) n[u++] = a[d];
      for (; d < e; ++d) { n[u] = n[u - colors] + a[d]; u++; }
    } else if (bits === 16) {
      const t = colors * 2;
      for (d = 0; d < t; ++d) n[u++] = a[d];
      for (; d < e; d += 2) {
        const sum = ((a[d] & 255) << 8) + (a[d + 1] & 255) + ((n[u - t] & 255) << 8) + (n[u - t + 1] & 255);
        n[u++] = (sum >> 8) & 255;
        n[u++] = sum & 255;
      }
    } else {
      const comp = new Uint8Array(colors + 1), mask = (1 << bits) - 1;
      let f = 0, p = 0;
      for (d = 0; d < this.columns; ++d) {
        for (let t = 0; t < colors; ++t) {
          if (inbits < bits) { inbuf = (inbuf << 8) | (a[f++] & 255); inbits += 8; }
          comp[t] = (comp[t] + (inbuf >> (inbits - bits))) & mask;
          inbits -= bits;
          outbuf = (outbuf << bits) | comp[t];
          outbits += bits;
          if (outbits >= 8) { n[p++] = (outbuf >> (outbits - 8)) & 255; outbits -= 8; }
        }
      }
      if (outbits > 0) n[p++] = (outbuf << (8 - outbits)) + (inbuf & ((1 << (8 - outbits)) - 1));
    }
    this.pass(n);
  }
  private png() {
    const e = this.rowBytes, t = this.pixBytes;
    const type = this.src.getByte(), r = this.src.getBytes(e) as unknown as number[];
    this.eof = !r.length;
    if (this.eof) return;
    const a = new Uint8Array(e), o = this.prev;
    let s: number, c = 0, l: number, u: number;
    switch (type) {
      case 0: for (s = 0; s < e; ++s) a[c++] = r[s]; break;
      case 1: for (s = 0; s < t; ++s) a[c++] = r[s]; for (; s < e; ++s) { a[c] = (a[c - t] + r[s]) & 255; c++; } break;
      case 2: for (s = 0; s < e; ++s) a[c++] = (o[s] + r[s]) & 255; break;
      case 3:
        for (s = 0; s < t; ++s) a[c++] = (o[s] >> 1) + r[s];
        for (; s < e; ++s) { a[c] = (((o[s] + a[c - t]) >> 1) + r[s]) & 255; c++; }
        break;
      case 4:
        for (s = 0; s < t; ++s) { l = o[s]; u = r[s]; a[c++] = l + u; }
        for (; s < e; ++s) {
          l = o[s];
          const up = o[s - t], left = a[c - t], p = left + l - up;
          let pa = p - left; if (pa < 0) pa = -pa;
          let pb = p - l; if (pb < 0) pb = -pb;
          let pc = p - up; if (pc < 0) pc = -pc;
          u = r[s];
          if (pa <= pb && pa <= pc) a[c++] = left + u;
          else if (pb <= pc) a[c++] = l + u;
          else a[c++] = up + u;
        }
        break;
      default: throw new BadData();
    }
    this.prev = a;
    this.emit(a.slice());
  }
}

const PICTURE_CODECS = ["DCTDecode", "DCT", "JPXDecode", "JPX", "JBIG2Decode", "CCITTFaxDecode", "CCF", "BrotliDecode"];

/** A number from a filter's parameters, as pdf.js's `get(key) || fallback` reads it. A reference or a value that
 * isn't a number makes the stream uncounted. */
function parm(p: Map<string, Value>, fallback: number, ...keys: string[]): number {
  const key = keys.find((k) => p.has(k));
  const v = key === undefined ? undefined : p.get(key);
  if (v === undefined || v === null || v === 0 || v === false) return fallback;
  if (typeof v !== "number") throw new NotRead(UNCOUNTED);
  return v;
}

/** pdf.js's PredictorStream setup: none without a dictionary or a predictor, nothing at all for one it doesn't know. */
function predictor(inner: Source, parms: Value, count: Count): Source {
  if (!(parms instanceof Map)) return inner;
  const kind = parm(parms, 1, "Predictor");
  if (kind <= 1) return inner;
  if (kind !== 2 && (kind < 10 || kind > 15)) return EMPTY;
  const colors = parm(parms, 1, "Colors"), bits = parm(parms, 8, "BPC", "BitsPerComponent"), columns = parm(parms, 1, "Columns");
  const pixBytes = (colors * bits + 7) >> 3, rowBytes = (columns * colors * bits + 7) >> 3;
  if (!(pixBytes > 0 && rowBytes > 0)) throw new NotRead(UNCOUNTED);
  // pdf.js makes room for a row before it reads one, so a wide row counts before it is made.
  count(rowBytes);
  return new Predictor(inner, count, kind, colors, bits, columns, pixBytes, rowBytes);
}

/** A Crypt filter's decryption, from its /Name, for a stream of a locked PDF; none when the PDF isn't locked. */
type Crypt = ((src: Source, name: string) => Source) | null;

/** One filter, as pdf.js's makeFilter sets it up. A filter it doesn't know passes its input through. */
function makeFilter(src: Source, name: string, parms: Value, count: Count, crypt: Crypt = null): Source {
  if (PICTURE_CODECS.includes(name)) throw new NotRead(UNCOUNTED);
  if (name === "Crypt") {
    // pdf.js passes the data through when the PDF isn't locked. Otherwise it decrypts it with the crypt filter that
    // /DecodeParms /Name gives, Identity when none.
    if (!crypt) return src;
    const named = parms instanceof Map ? parms.get("Name") : undefined;
    if (isRef(named) || isRef(parms)) throw new NotRead(UNCOUNTED);
    return crypt(src, isName(named) ? named.name : "Identity");
  }
  try {
    switch (name) {
      case "Fl": case "FlateDecode": return parms ? predictor(new Flate(src, count), parms, count) : new Flate(src, count);
      case "LZW": case "LZWDecode": {
        if (!parms) return new Lzw(src, count, 1);
        if (!(parms instanceof Map)) return EMPTY;
        let early = 1;
        if (parms.has("EarlyChange")) {
          const v = parms.get("EarlyChange");
          if (typeof v !== "number") throw new NotRead(UNCOUNTED);
          early = v;
        }
        return predictor(new Lzw(src, count, early), parms, count);
      }
      case "A85": case "ASCII85Decode": return new Ascii85(src, count);
      case "AHx": case "ASCIIHexDecode": return new AsciiHex(src, count);
      case "RL": case "RunLengthDecode": return new RunLength(src, count);
    }
    return src;
  } catch (e) {
    if (e instanceof NotRead) throw e;
    return EMPTY;
  }
}

/** A stream's filters, as pdf.js's Parser.filter chains them. Gives src itself when nothing decodes. */
function filters(dict: Map<string, Value>, src: Source, count: Count, crypt: Crypt = null): Source {
  const filter = dict.has("F") ? dict.get("F") : dict.get("Filter");
  const parms = dict.has("DP") ? dict.get("DP") : dict.get("DecodeParms");
  if (isRef(filter) || isRef(parms) || (Array.isArray(filter) && filter.some(isRef)) || (Array.isArray(parms) && parms.some(isRef))) {
    throw new NotRead(UNCOUNTED);
  }
  if (isName(filter)) return makeFilter(src, filter.name, parms ?? null, count, crypt);
  if (!Array.isArray(filter)) return src;
  let out = src;
  filter.forEach((f, i) => {
    if (!isName(f)) throw new NotRead(UNCOUNTED);
    const p = Array.isArray(parms) && i in parms ? parms[i] : null;
    out = makeFilter(out, f.name, p, count, crypt);
  });
  return out;
}

// ---- The check ----

/** Refuses a PDF whose streams unpack to more than most, or one it can't count. */
export function checkPdf(bytes: Uint8Array, most = PDF_UNPACKED_BYTES): void {
  const text = new TextDecoder("latin1").decode(bytes);
  let total = 0;
  const count: Count = (n) => { total += n; if (total > most) throw new NotRead(tooLarge(most)); };

  type Found = { number: number; gen: number; dict: Map<string, Value>; start: number };
  const streams: Found[] = [];
  /** Each object read, by its number, to follow references. A picture's own dictionary is marked. */
  const objects: { number: number; value: Value; picture: boolean }[] = [];
  let unnumbered = 0;
  const keep = (number: number, value: Value, picture = false) =>
    objects.push({ number: Number.isInteger(number) ? number : --unnumbered, value, picture });
  /** A Type3 glyph draws, so every picture is counted. */
  let cautious = false;
  /** A Type3 font's glyphs draw pictures, which pdf.js decodes and lays out while it loads the font. */
  let glyphsDraw = false;
  const tied = new Set<number>();
  /** Each dictionary pdf.js might take as its trailer: one with /Root, after a trailer keyword, as an xref stream's
   * dictionary or, in its repair of a broken file, any object. pdf.js reads /Encrypt and /ID from its trailer alone. A
   * dictionary with no /Root never is its trailer, such as a linearized file's last one, which names no /Encrypt. */
  const locks: { encrypt: Value; id: Value }[] = [];
  /** Trailers pdf.js might read that name no /Encrypt: with locks beside them, the lock can't be followed. */
  let plain = 0;
  const trailer = (d: Value) => {
    if (!(d instanceof Map) || !d.has("Root")) return;
    if (d.has("Encrypt")) locks.push({ encrypt: d.get("Encrypt")!, id: d.get("ID") ?? null });
    else plain++;
  };

  // A picture only to pdf.js: an image that isn't also laid out as an xref stream or an object stream.
  const picture = (d: Map<string, Value>) => isName(d.get("Subtype"), "Image") && !d.has("W") && !d.has("N") && !d.has("First");

  // Every obj keyword in the file, stream data included. It follows a digit, a full stop, whitespace or a delimiter,
  // as pdf.js's lexer splits 0obj and 0.obj. It comes before whitespace, a delimiter or the end.
  for (let at = text.indexOf("obj"); at >= 0; at = text.indexOf("obj", at + 1)) {
    const before = bytes[at - 1];
    if (at > 0 && regular(before) && !digit(before) && before !== 0x2e) continue;
    if (regular(bytes[at + 3])) continue;
    // The object's number and generation, read back over whitespace. A number pdf.js might read another way, such as
    // 4.0 or +4, is left unknown, so a picture with it is counted.
    let k = at - 1;
    const back = () => {
      while (k >= 0 && SPECIAL[bytes[k]] === 1) k--;
      if (k >= 0 && bytes[k] === 0x2e) return "";
      let n = "";
      while (k >= 0 && digit(bytes[k])) n = String.fromCharCode(bytes[k--]) + n;
      return n && (k < 0 || !regular(bytes[k])) ? n : "";
    };
    const generation = back(), number = generation ? back() : "";
    const parser = new Lexer(bytes, at + 3);
    let value: Value, read: Parser;
    try {
      read = new Parser(parser);
      value = read.object();
    } catch (e) {
      if (!(e instanceof Unreadable)) throw e;
      // pdf.js may read it at an xref offset, whatever comes before obj, and follow what it names.
      throw new NotRead(UNCOUNTED);
    }
    trailer(value);
    const n = number ? Number(number) : NaN;
    if (!read.stream || !(value instanceof Map)) { keep(n, value); continue; }
    keep(n, value, picture(value));
    tied.add(read.buf2At);
    // The data starts on the next line, as pdf.js's skipToNextLine finds it.
    parser.skipToNextLine();
    streams.push({ number: n, gen: generation ? Number(generation) : NaN, dict: value, start: parser.pos });
  }
  // A dictionary followed by a stream keyword is a stream to pdf.js: each must be one the scan read.
  for (let at = text.indexOf(">>"); at >= 0; at = text.indexOf(">>", at + 2)) {
    const lexer = new Lexer(bytes, at + 2);
    let next: Value;
    try { next = lexer.token(); } catch { continue; }
    if (isCmd(next, "stream") && !tied.has(lexer.start)) throw new NotRead(UNCOUNTED);
  }
  // A trailer names /Encrypt in the clear. A trailer this can't read may hide it.
  for (let at = text.indexOf("trailer"); at >= 0; at = text.indexOf("trailer", at + 1)) {
    if (at > 0 && regular(bytes[at - 1])) continue;
    try {
      const t = new Parser(new Lexer(bytes, at + 7), true).object();
      trailer(t);
    } catch {
      const lexer = new Lexer(bytes, at + 7);
      try { if (isCmd(lexer.token(), "<<")) throw new NotRead(UNCOUNTED); } catch (e) { if (e instanceof NotRead) throw e; }
    }
  }
  let lock: Lock | null = null;
  if (locks.length && plain) throw new NotRead(UNCOUNTED);
  if (locks.length) lock = unlock(locks, objects);

  /** A stream's own bytes: they end at its /Length or its first endstream, whichever is later. */
  const own = (s: Found) => {
    const length = s.dict.get("Length"), endstream = text.indexOf("endstream", s.start);
    const end = Math.min(bytes.length, Math.max(endstream < 0 ? bytes.length : endstream, s.start + (typeof length === "number" && length > 0 ? length : 0)));
    return bytes.subarray(s.start, end);
  };
  /** Whether pdf.js may read a stream of a locked PDF both decrypted and as it stands. It reads an xref stream before
   * the lock, whatever its /Type, so any stream with /W or /Type /XRef may be one, and it decrypts the same object
   * fetched as anything else. It reads metadata as it stands when /EncryptMetadata is false, but only when it reads
   * the catalog's /Metadata: the same stream drawn as a page is decrypted. */
  const both = (s: Found) => !!lock && (s.dict.has("W") || isName(s.dict.get("Type"), "XRef") ||
    (isName(s.dict.get("Type"), "Metadata") && !lock.encryptMetadata));

  /** Decodes one stream through its filters, counting what each gives. With keep, gives the last filter's output.
   * With clear, a locked PDF's stream is read as it stands, as pdf.js reads an xref stream. */
  const decode = (s: Found, keep: boolean, counter: Count = count, clear = false): Uint8Array => {
    const build = (raw: Source) => {
      if (!lock || clear) return filters(s.dict, raw, counter);
      // pdf.js decrypts each stream it fetches through the xref, keyed by the object's number and generation. A
      // stream whose filters include Crypt is decrypted by that filter alone.
      if (!Number.isInteger(s.number) || !Number.isInteger(s.gen) || s.number < 0) throw new NotRead(UNCOUNTED);
      const l = lock;
      const named = (name?: string) => { try { return l.cipher(s.number, s.gen, name); } catch { throw new NotRead(UNCOUNTED); } };
      const crypt: Crypt = (inner, name) => decrypted(inner, named(name));
      const filter = s.dict.has("F") ? s.dict.get("F") : s.dict.get("Filter");
      const hasCrypt = isName(filter, "Crypt") || (Array.isArray(filter) && filter.some((f) => isName(f, "Crypt")));
      const src = hasCrypt ? raw : decrypted(raw, named(isName(s.dict.get("Type"), "EmbeddedFile") ? l.embeddedFilter : undefined));
      return filters(s.dict, src, counter, crypt);
    };
    let out = build(new Raw(bytes, s.start));
    if (out instanceof Raw || out instanceof Through) {
      // No filter decodes: the data is the stream's own bytes, and only they are decrypted, as pdf.js decrypts a
      // stream of its own length. Decrypting on to the end of the file would read the rest of it as this stream.
      if (!keep) return NONE;
      out = build(new Raw(own(s), 0));
      const parts: Uint8Array[] = [];
      for (let b = out.getBytes(65536); b.length; b = out.getBytes(65536)) parts.push(b);
      return join(parts);
    }
    const parts: Uint8Array[] = [];
    try {
      for (;;) {
        const b = out.getBytes(65536);
        if (!b.length) break;
        if (keep) parts.push(b);
      }
    } catch (e) {
      if (e instanceof NotRead) throw e;
      // pdf.js stops at the same broken data, and keeps what came before it, which is counted.
    }
    return keep ? join(parts) : NONE;
  };

  // An object stream's objects, read as pdf.js reads them: the numbers on its first line, then each object between
  // its offset and the next. pdf.js reads any stream with whole numbers /N and /First this way, whatever its /Type.
  const readObjStm = (s: Found, raw: Uint8Array) => {
    const n = s.dict.get("N"), first = s.dict.get("First");
    if (isRef(n) || isRef(first)) throw new NotRead(UNCOUNTED);
    if (!Number.isInteger(n) || !Number.isInteger(first)) return;
    try {
      const head = new Parser(new Lexer(raw, 0));
      const numbers: number[] = [], offsets: number[] = [];
      for (let i = 0; i < (n as number); i++) {
        const number = head.object(), offset = head.object();
        if (!Number.isInteger(number) || !Number.isInteger(offset)) throw new Unreadable();
        numbers.push(number as number);
        offsets.push(offset as number);
      }
      for (let i = 0; i < numbers.length; i++) {
        const start = (first as number) + offsets[i];
        const end = i < numbers.length - 1 ? (first as number) + offsets[i + 1] : raw.length;
        if (end < start) throw new Unreadable();
        try {
          const p = new Parser(new Lexer(raw, start, end));
          const value = p.object();
          // pdf.js reads a stream in an object stream too, where this doesn't follow it.
          if (p.stream) throw new NotRead(UNCOUNTED);
          keep(numbers[i], value);
        } catch (e) {
          if (!(e instanceof Unreadable)) throw e;
          throw new NotRead(UNCOUNTED);
        }
      }
    } catch (e) {
      if (!(e instanceof Unreadable)) throw e;
      throw new NotRead(UNCOUNTED);
    }
  };
  for (const s of streams) {
    if (picture(s.dict)) continue;
    const objStm = s.dict.has("N") && s.dict.has("First");
    const decoded = decode(s, objStm);
    if (both(s)) {
      // An object stream read both ways can't be followed.
      if (objStm) throw new NotRead(UNCOUNTED);
      decode(s, false, count, true);
    }
    if (objStm) readObjStm(s, decoded);
  }

  // Where each reference comes from: xobject is the value of an /XObject key, and entry is an entry of that value.
  // top:N is an entry of object N's own dictionary, picture is inside a picture's own dictionary, other is the rest.
  const from = new Map<number, Set<string>>();
  const note = (n: number, how: string) => from.set(n, (from.get(n) ?? new Set()).add(how));
  /** The streams a Type3 font draws its glyphs with, and the objects that list them. */
  const glyphs = new Set<number>(), glyphLists = new Set<number>();
  const charProcs = (x: Value) => {
    if (isRef(x)) glyphLists.add(x.ref);
    else if (x instanceof Map) for (const e of x.values()) if (isRef(e)) glyphs.add(e.ref);
  };
  const walk = (v: Value, how: string, depth: number) => {
    if (depth > 600) throw new NotRead(UNCOUNTED);
    if (isRef(v)) return note(v.ref, how);
    const inner = how === "picture" ? "picture" : "other";
    if (Array.isArray(v)) { for (const x of v) walk(x, inner, depth + 1); return; }
    if (v instanceof Map) {
      for (const [key, x] of v) {
        if (key === "CharProcs") charProcs(x);
        if (inner === "other" && key === "XObject" && x instanceof Map) for (const e of x.values()) walk(e, "entry", depth + 1);
        else walk(x, inner === "other" && key === "XObject" ? "xobject" : inner, depth + 1);
      }
    }
  };
  for (const { number, value, picture: own } of objects) {
    if (own) { walk(value, "picture", 0); continue; }
    if (value instanceof Map) {
      for (const [key, x] of value) {
        if (key === "CharProcs") charProcs(x);
        if (key === "XObject" && x instanceof Map) for (const e of x.values()) walk(e, "entry", 1);
        else walk(x, key === "XObject" ? "xobject" : isRef(x) ? `top:${number}` : "other", 1);
      }
    } else walk(value, "other", 0);
  }
  for (const { number, value } of objects) {
    if (glyphLists.has(number) && value instanceof Map) for (const e of value.values()) if (isRef(e)) glyphs.add(e.ref);
  }
  // A glyph list this found no object for may hide glyphs with inline images, which can't be counted.
  if ([...glyphLists].some((n) => !objects.some((o) => o.number === n && o.value instanceof Map))) throw new NotRead(UNCOUNTED);
  // pdf.js lays out a Type3 font's glyphs while it loads the font. It decodes any picture they draw with an inline
  // image, a Do, a pattern or a shading. An inline image isn't a stream this can find, so the PDF is refused.
  // A glyph stream whose number this couldn't read may be any of them. They are decoded again here, so together
  // they count against a cap of their own.
  let again = 0;
  for (const s of streams) {
    if (!glyphs.has(s.number) && !((glyphs.size || glyphLists.size) && !Number.isInteger(s.number))) continue;
    const counter: Count = (n) => { again += n; if (again > most) throw new NotRead(tooLarge(most)); };
    const read = both(s) ? [decode(s, true, counter), decode(s, true, counter, true)] : [decode(s, true, counter)];
    const content = read.map((b) => new TextDecoder("latin1").decode(b)).join("\n");
    if (operator(content, "BI")) throw new NotRead(UNCOUNTED);
    if (["Do", "sh", "scn", "SCN"].some((op) => operator(content, op))) { glyphsDraw = true; cautious = true; }
  }

  // An object reached only as the value of /XObject keys is an XObject dictionary: its own entries draw by /Subtype.
  const xobjectDict = (n: number) => { const f = from.get(n); return !!f && [...f].every((h) => h === "xobject"); };
  const reachedOtherwise = new Set<number>();
  for (const [n, hows] of from) {
    for (const how of hows) {
      if (how === "entry" || how === "picture") continue;
      if (how.startsWith("top:") && xobjectDict(Number(how.slice(4)))) continue;
      reachedOtherwise.add(n);
    }
  }
  for (const s of streams) {
    if (!picture(s.dict)) continue;
    // A picture nothing references is counted too: pdf.js only reaches one through a reference this missed.
    if (!cautious && Number.isInteger(s.number) && s.number >= 0 && !reachedOtherwise.has(s.number) && from.has(s.number)) continue;
    decode(s, false);
    if (both(s)) decode(s, false, count, true);
    if (glyphsDraw) {
      // pdf.js lays out a drawn picture at the size its dictionary gives, four bytes a pixel at most.
      const size = (a: string, b: string) => s.dict.has(a) ? s.dict.get(a) : s.dict.get(b);
      const w = size("W", "Width"), h = size("H", "Height");
      if (isRef(w) || isRef(h)) throw new NotRead(UNCOUNTED);
      if (typeof w === "number" && typeof h === "number" && w > 0 && h > 0) count(w * h * 4);
    }
  }
}

/** Whether content uses an operator: the name at the start of a token, as pdf.js splits Dox into Do and x. */
function operator(content: string, op: string): boolean {
  for (let at = content.indexOf(op); at >= 0; at = content.indexOf(op, at + 1)) {
    const before = content.charCodeAt(at - 1);
    if (at === 0 || !/[A-Za-z'"*_]/.test(String.fromCharCode(before))) return true;
  }
  return false;
}

/** The lock pdf.js opens a PDF with, from every /Encrypt its trailers and xref streams name. pdf.js uses the newest,
 * which this can't tell, so they must all name the same dictionary and the same first /ID. When they differ, the PDF
 * is uncounted. A lock this can't open refuses the PDF as locked: a password that isn't empty, another security
 * handler, or a dictionary it can't find. */
function unlock(locks: { encrypt: Value; id: Value }[], objects: { number: number; value: Value }[]): Lock {
  const resolve = (v: Value): Value | undefined => {
    if (!isRef(v)) return v;
    const found = objects.filter((o) => o.number === v.ref);
    return found.length === 1 ? found[0].value : undefined;
  };
  const key = (v: Value | undefined): string => JSON.stringify(v ?? null, (_, x) => x instanceof Map ? [...x.entries()] : x);
  const firstId = (id: Value) => Array.isArray(id) && id[0] && typeof id[0] === "object" && "str" in id[0] ? (id[0] as Str).str : null;
  if (new Set(locks.map((l) => key(l.encrypt))).size !== 1 || new Set(locks.map((l) => firstId(l.id))).size !== 1) throw new NotRead(UNCOUNTED);
  const dict = resolve(locks[0].encrypt), id = firstId(locks[0].id);
  // pdf.js reads the handler's values through references; this reads them direct.
  const direct = (v: Value): boolean => !isRef(v) && (!(v instanceof Map) || [...v.values()].every(direct)) && (!Array.isArray(v) || v.every(direct));
  if (!(dict instanceof Map) || id === null || !direct(dict)) throw new NotRead(LOCKED);
  try {
    return openLock(dict as Map<string, unknown>, id);
  } catch (e) {
    if (e instanceof Locked || e instanceof Unsupported) throw new NotRead(LOCKED);
    // A value of the wrong size for its cipher, say: pdf.js can't open it either.
    throw new NotRead(LOCKED);
  }
}
