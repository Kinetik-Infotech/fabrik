// The Login card's password generator and strength check, and its word list.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const cards = new URL("../cards/", import.meta.url);
const source = readFileSync(new URL("password-tools.js", cards), "utf8");
const wordlist = readFileSync(new URL("eff-short-words.js", cards), "utf8");
const WORDS = new Function(`${wordlist}\nreturn WORDS;`)();
const P = new Function("WORDS", `${source}\nreturn PasswordTools;`)(WORDS);

test("the word list has 1,296 distinct lowercase words, as the EFF short list does", () => {
  assert.equal(WORDS.length, 1296);
  assert.equal(new Set(WORDS).size, 1296);
  assert.ok(WORDS.every((w) => /^[a-z]{3,5}$/.test(w)), WORDS.find((w) => !/^[a-z]{3,5}$/.test(w)));
});

test("random characters: 12 to 64, 24 when left out, every set it uses, and its bits", () => {
  const r = P.characters(undefined, true);
  assert.equal(r.password.length, 24);
  assert.match(r.password, /[a-z]/); assert.match(r.password, /[A-Z]/); assert.match(r.password, /[2-9]/); assert.match(r.password, /[!#$%&*+\-=?@^_~]/);
  assert.equal(r.bits, Math.floor(24 * Math.log2(71)));
  assert.equal(P.characters(5, false).password.length, 12);
  assert.equal(P.characters(100, false).password.length, 64);
  assert.doesNotMatch(P.characters(40, false).password, /[!#$%&*+\-=?@^_~]/);
  assert.notEqual(P.characters(24, true).password, P.characters(24, true).password);
});

test("words: 4 to 8, 5 when left out, from the list, hyphens, one capital and one digit, and their bits", () => {
  const r = P.words();
  const parts = r.password.split("-");
  assert.equal(parts.length, 5);
  assert.equal(parts.filter((p) => /^[A-Z]/.test(p)).length, 1);
  assert.equal((r.password.match(/[0-9]/g) || []).length, 1);
  assert.ok(parts.every((p) => WORDS.includes(p.toLowerCase().replace(/[0-9]$/, ""))), r.password);
  assert.equal(r.bits, Math.floor(5 * Math.log2(1296) + Math.log2(10)));
  assert.equal(P.words(2).password.split("-").length, 4);
  assert.equal(P.words(20).password.split("-").length, 8);
});

test("the strength check calls a short, common, repeated or own-name password weak, and says why", () => {
  assert.match(P.strength("Tr0ub4dor&3").reason, /shorter than 12/);
  assert.equal(P.strength("Password1234!").rating, "weak");
  assert.match(P.strength("Password1234!").reason, /choose most/);
  assert.match(P.strength("qwertyuiop!!").reason, /choose most/);
  assert.match(P.strength("aaaaaaaaaaaaaaaaaaaa").reason, /repeats/);
  assert.match(P.strength("Acme-Portal-2026-x9!", { service: "Acme portal", username: "ops@example.com" }).reason, /service or username/);
  assert.match(P.strength("opsteam-2026-x9!Q", { service: "Portal", username: "opsteam@example.com" }).reason, /service or username/);
  assert.match(P.strength("123498765012").reason, /too few kinds/);
  assert.ok(P.strength("123498765012").bits < P.FAIR);
});

test("a long mixed password is strong, a middling one fair, and each gives its bits", () => {
  const strong = P.strength("kV7#pQ2!wZ9@mT4$xR8%");
  assert.equal(strong.rating, "strong");
  assert.ok(strong.bits >= P.STRONG, strong.bits);
  const fair = P.strength("Kv7pQ2wZ9mTa");
  assert.equal(fair.rating, "fair");
  assert.ok(fair.bits >= P.FAIR && fair.bits < P.STRONG, fair.bits);
  assert.equal(P.strength(P.characters(24, true).password).rating, "strong");
});
