// The Login card's locking code, run under Node's WebCrypto, which is the browser's.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../cards/vault-crypto.js", import.meta.url), "utf8");
const V = new Function(`${source}\nreturn VaultCrypto;`)();

async function person(passphrase = "correct horse battery staple") {
  const secretKey = V.makeSecretKey(), salt = V.makeSalt();
  const pair = await V.makeKeyPair();
  const locked = await V.lockPrivate(pair.privateKey, await V.unlockKey(passphrase, secretKey, salt));
  return { passphrase, secretKey, salt, publicKey: pair.publicKey, lockedPrivate: locked };
}
const privateOf = async (p, passphrase = p.passphrase, secretKey = p.secretKey) =>
  V.unlockPrivate(p.lockedPrivate, await V.unlockKey(passphrase, secretKey, p.salt));

test("a Secret Key has A3- and 26 characters, and is read back however it is typed", () => {
  const k = V.makeSecretKey();
  assert.match(k, /^A3-[A-Z2-9]{6}(-[A-Z2-9]{5}){4}$/);
  assert.equal(V.cleanSecretKey(k.toLowerCase().replaceAll("-", " ")), k.slice(3).replaceAll("-", ""));
  assert.equal(V.cleanSecretKey("A3-ABC"), null);
  assert.equal(V.cleanSecretKey("B3" + k.slice(2)), null);
  assert.notEqual(V.makeSecretKey(), V.makeSecretKey());
});

test("a person's private key unlocks with their passphrase and Secret Key, and with neither alone", async () => {
  const p = await person();
  await privateOf(p);
  await assert.rejects(privateOf(p, "wrong passphrase"), /didn't unlock/);
  await assert.rejects(privateOf(p, p.passphrase, V.makeSecretKey()), /didn't unlock/);
  await assert.rejects(V.unlockKey(p.passphrase, "not a key", p.salt), /isn't a Secret Key/);
});

test("a login locked for one person opens for them, and not for another", async () => {
  const a = await person(), b = await person("another passphrase");
  const item = await V.makeItemKey();
  const fields = { password: "hunter2-but-long", previous: "old one", notes: "Card ends 4411" };
  const locked = await V.lockItem(item, fields, "L1");
  assert.doesNotMatch(locked, /hunter2|old one|4411/);
  const toA = await V.shareKey(item, a.publicKey, "login L1 for A");
  const opened = await V.openSharedKey(toA, await privateOf(a), "login L1 for A");
  assert.deepEqual(await V.unlockItem(opened, locked, "L1"), fields);
  await assert.rejects(V.openSharedKey(toA, await privateOf(b), "login L1 for A"), /wasn't shared with your key/);
  // A copy or locked fields moved to another login or person are refused.
  await assert.rejects(V.openSharedKey(toA, await privateOf(a), "login L2 for A"), /wasn't shared with your key/);
  await assert.rejects(V.unlockItem(opened, locked, "L2"), /didn't unlock/);
});

test("a person shares a login they can open with a newcomer", async () => {
  const a = await person(), b = await person("b's passphrase");
  const item = await V.makeItemKey();
  const locked = await V.lockItem(item, { password: "p" }, "L1");
  const itemForA = await V.openSharedKey(await V.shareKey(item, a.publicKey, "login L1 for A"), await privateOf(a), "login L1 for A");
  const toB = await V.shareKey(itemForA, b.publicKey, "login L1 for B");
  assert.deepEqual(await V.unlockItem(await V.openSharedKey(toB, await privateOf(b), "login L1 for B"), locked, "L1"), { password: "p" });
});

test("recovery: an administrator restores a person who forgot their passphrase", async () => {
  const recovery = await V.makeKeyPair();
  const p = await person();
  const recoveryCopy = await V.shareKey(await privateOf(p), recovery.publicKey, "recovery of P");
  const item = await V.makeItemKey();
  const locked = await V.lockItem(item, { password: "kept" }, "L1");
  const toP = await V.shareKey(item, p.publicKey, "login L1 for P");
  // The person forgot their passphrase. The administrator's card opens the recovery copy...
  const restored = await V.openSharedKey(recoveryCopy, recovery.privateKey, "recovery of P");
  // ...and the person's card locks it under a new passphrase and Secret Key.
  const secretKey = V.makeSecretKey(), salt = V.makeSalt();
  const relocked = await V.lockPrivate(restored, await V.unlockKey("new passphrase", secretKey, salt));
  const back = await V.unlockPrivate(relocked, await V.unlockKey("new passphrase", secretKey, salt));
  assert.deepEqual(await V.unlockItem(await V.openSharedKey(toP, back, "login L1 for P"), locked, "L1"), { password: "kept" });
});

test("a tampered locked login is refused", async () => {
  const item = await V.makeItemKey();
  const locked = await V.lockItem(item, { password: "p" }, "L1");
  const bad = locked.slice(0, -2) + (locked.at(-2) === "A" ? "B" : "A") + locked.at(-1);
  await assert.rejects(V.unlockItem(item, bad, "L1"), /didn't unlock/);
  await assert.rejects(V.unlockItem(item, "v9.abc", "L1"), /form the card doesn't know/);
});

test("a fingerprint is the same for the same key, 26 characters in groups of five", async () => {
  const a = await V.makeKeyPair();
  assert.equal(await V.fingerprint(a.publicKey), await V.fingerprint(a.publicKey));
  assert.match(await V.fingerprint(a.publicKey), /^([A-Z2-9]{5} ){5}[A-Z2-9]$/);
  assert.notEqual(await V.fingerprint(a.publicKey), await V.fingerprint((await V.makeKeyPair()).publicKey));
});
