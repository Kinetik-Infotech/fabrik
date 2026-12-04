// lib/normalise.mjs: the values the match job cleans before it compares two systems' records, with the real
// libphonenumber-js, any-ascii and DuckDB, downloaded once into the cache.
import test from "node:test";
import assert from "node:assert/strict";
import { loadNormalisers, wordWeights } from "../cli/lib/normalise.mjs";
import { openDatabase } from "../cli/lib/duckdb.mjs";

test("a UK number written with and without its country code cleans to one E.164 number", async () => {
  const clean = await loadNormalisers();
  assert.equal(clean.phone("+44 7700 900123", "GB"), "+447700900123");
  assert.equal(clean.phone("07700 900123", "GB"), "+447700900123");
});

test("Smith Ltd and Smith Limited clean to one name, as do other spellings of a company suffix", async () => {
  const clean = await loadNormalisers();
  assert.equal(clean.company("Smith Ltd"), clean.company("Smith Limited"));
  assert.equal(clean.company("Smith Ltd."), clean.company("SMITH LIMITED"));
  assert.equal(clean.company("Smith L.L.C."), clean.company("Smith LLC"));
  assert.equal(clean.company("Smith & Daughters Inc"), clean.company("Smith and Daughters Incorporated"));
});

test("emails are lower case, addresses keep their postcode apart, and other alphabets are written in Latin letters", async () => {
  const clean = await loadNormalisers();
  assert.equal(clean.email(" Ada@Brightwater.Example "), "ada@brightwater.example");
  assert.equal(clean.email("not an address"), null);
  assert.deepEqual(clean.address("4 Harbour Row, Lowtown, zz1 1aa"), { parts: ["4 harbour row", "lowtown"], postcode: "ZZ1 1AA" });
  assert.equal(clean.name("Ζωή Παππά"), clean.name("Zoi Pappa"));
});

test("a common name word such as Smith weighs less than a rare surname", async () => {
  const clean = await loadNormalisers();
  const db = await openDatabase();
  try {
    const weights = await wordWeights(db, ["Mira Smith", "John Smith Ltd", "Rae Smith", "J Smith Plumbing", "Teodor Quillfeather"], clean);
    assert.ok(weights.get("smith") < weights.get("quillfeather"), `smith ${weights.get("smith")}, quillfeather ${weights.get("quillfeather")}`);
  } finally { db.close(); }
});
