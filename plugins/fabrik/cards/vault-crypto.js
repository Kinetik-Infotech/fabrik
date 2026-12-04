// The Login card's locking code. A shared login's password is locked here, in the person's browser, before it is saved,
// and unlocked here after it is fetched, so fabrik's database holds only locked data. make-card.ts puts this file into
// login.html where it says VAULT_CRYPTO. The tests load it in Node, whose crypto.subtle is the browser's.
//
// Each person unlocks their vault with a passphrase they choose and a Secret Key the card makes. Neither is their fabrik
// sign-in password, which Supabase Auth receives at every sign-in. The two are joined into one unlock key, which locks
// the private half of the person's key pair. Each login has its own item key, which locks its fields, and the item key
// is locked once for each person who opens the login, to their public key. Locked data is one string: "v1." then
// base64url of the 12-byte IV followed by the AES-GCM ciphertext and its tag.
var VaultCrypto = (function () {
  var subtle = globalThis.crypto.subtle;
  var ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  var ROUNDS = 600000;
  var CURVE = { name: "ECDH", namedCurve: "P-256" };
  var enc = new TextEncoder(), dec = new TextDecoder();

  function b64(bytes) {
    var s = "", a = new Uint8Array(bytes);
    for (var i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function unb64(text) {
    var s = atob(String(text).replace(/-/g, "+").replace(/_/g, "/"));
    var a = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) a[i] = s.charCodeAt(i);
    return a;
  }
  function random(n) { return globalThis.crypto.getRandomValues(new Uint8Array(n)); }

  // A Secret Key: "A3-" and 26 characters from ALPHABET, 130 random bits, shown in groups of the 26 as 6-5-5-5-5.
  function makeSecretKey() {
    var out = "", bytes = random(26);
    for (var i = 0; i < 26; i++) out += ALPHABET[bytes[i] & 31];
    return "A3-" + out.slice(0, 6) + "-" + out.slice(6, 11) + "-" + out.slice(11, 16) + "-" + out.slice(16, 21) + "-" + out.slice(21);
  }
  // A Secret Key as typed, with spaces, dashes and case set aside, or null when it is not one.
  function cleanSecretKey(text) {
    var s = String(text || "").toUpperCase().replace(/[\s-]/g, "");
    if (s.indexOf("A3") !== 0) return null;
    s = s.slice(2);
    if (s.length !== 26) return null;
    for (var i = 0; i < s.length; i++) if (ALPHABET.indexOf(s[i]) < 0) return null;
    return s;
  }

  async function hkdfBits(keyBytes, salt, info) {
    var base = await subtle.importKey("raw", keyBytes, "HKDF", false, ["deriveBits"]);
    return new Uint8Array(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: salt, info: enc.encode(info) }, base, 256));
  }

  // The unlock key: PBKDF2 of the passphrase, and HKDF of the Secret Key, each 256 bits, joined by XOR and passed
  // through HKDF once more. Neither secret alone gives it. salt is the person's own, base64url, kept with their key.
  async function unlockKey(passphrase, secretKey, salt) {
    var clean = cleanSecretKey(secretKey);
    if (!clean) throw new Error("That isn't a Secret Key. It starts A3- and has 26 letters and digits after it.");
    if (!passphrase) throw new Error("Type your vault passphrase.");
    var s = unb64(salt);
    var pw = await subtle.importKey("raw", enc.encode(String(passphrase).normalize("NFKD")), "PBKDF2", false, ["deriveBits"]);
    var a = new Uint8Array(await subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: s, iterations: ROUNDS }, pw, 256));
    var b = await hkdfBits(enc.encode(clean), s, "fabrik vault secret key");
    for (var i = 0; i < 32; i++) a[i] ^= b[i];
    var joined = await hkdfBits(a, s, "fabrik vault unlock key");
    return subtle.importKey("raw", joined, "AES-GCM", false, ["encrypt", "decrypt"]);
  }

  // context, when given, is bound to the locked data, so it unlocks only for the same context: a login's fields for that
  // login, and a key's copy for that login and that person. A copy moved to another login or person is refused.
  function params(iv, context) {
    var p = { name: "AES-GCM", iv: iv };
    if (context) p.additionalData = enc.encode(String(context));
    return p;
  }
  async function lock(key, bytes, context) {
    var iv = random(12);
    var ct = new Uint8Array(await subtle.encrypt(params(iv, context), key, bytes));
    var all = new Uint8Array(12 + ct.length);
    all.set(iv); all.set(ct, 12);
    return "v1." + b64(all);
  }
  async function unlock(key, locked, context) {
    var text = String(locked || "");
    if (text.indexOf("v1.") !== 0) throw new Error("This locked data is in a form the card doesn't know.");
    var all = unb64(text.slice(3));
    try {
      return new Uint8Array(await subtle.decrypt(params(all.slice(0, 12), context), key, all.slice(12)));
    } catch (e) {
      throw new Error("It didn't unlock.");
    }
  }

  // A new key pair: the public key as base64url SPKI, and the private key as a CryptoKey.
  async function makeKeyPair() {
    var pair = await subtle.generateKey(CURVE, true, ["deriveBits"]);
    return { publicKey: b64(await subtle.exportKey("spki", pair.publicKey)), privateKey: pair.privateKey };
  }
  async function lockPrivate(privateKey, withKey) {
    return lock(withKey, new Uint8Array(await subtle.exportKey("pkcs8", privateKey)));
  }
  async function unlockPrivate(locked, withKey) {
    return subtle.importKey("pkcs8", await unlock(withKey, locked), CURVE, true, ["deriveBits"]);
  }
  function makeSalt() { return b64(random(16)); }

  // A login's item key, new and random, and its fields locked and unlocked with it.
  async function makeItemKey() { return subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]); }
  async function lockItem(itemKey, fields, loginId) { return lock(itemKey, enc.encode(JSON.stringify(fields)), "login " + need(loginId)); }
  async function unlockItem(itemKey, locked, loginId) { return JSON.parse(dec.decode(await unlock(itemKey, locked, "login " + need(loginId)))); }
  function need(v) { if (!v) throw new Error("The card has no id to bind this to."); return String(v); }

  // The key shared between a single-use key pair and a person's public key, for one item key.
  async function wrapKey(privateKey, publicKey, salt, context) {
    var bits = new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: publicKey }, privateKey, 256));
    var k = await hkdfBits(bits, salt, "fabrik vault share " + context);
    return subtle.importKey("raw", k, "AES-KW", false, ["wrapKey", "unwrapKey"]);
  }
  // A key (an item key, or a person's private key for recovery) locked to one public key, for one context, such as
  // "login <id> for <actor id>". The result names the single-use public key, a salt and the wrapped key, joined with
  // dots after "s1.". It opens only with the same context.
  async function shareKey(key, publicKey, context) {
    context = need(context);
    var them = await subtle.importKey("spki", unb64(publicKey), CURVE, false, []);
    var once = await subtle.generateKey(CURVE, true, ["deriveBits"]);
    var salt = random(16);
    var wrapped, kind;
    if (key.algorithm.name === "AES-GCM") { kind = "a"; wrapped = await subtle.wrapKey("raw", key, await wrapKey(once.privateKey, them, salt, context), "AES-KW"); }
    else { kind = "p"; wrapped = await lock(await aesFromKw(once.privateKey, them, salt), new Uint8Array(await subtle.exportKey("pkcs8", key)), context); }
    return ["s1", kind, b64(await subtle.exportKey("spki", once.publicKey)), b64(salt), kind === "a" ? b64(wrapped) : wrapped].join(".");
  }
  // AES-KW wraps only whole 8-byte blocks of key, so a private key goes under AES-GCM from the same shared secret.
  async function aesFromKw(privateKey, publicKey, salt) {
    var bits = new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: publicKey }, privateKey, 256));
    var k = await hkdfBits(bits, salt, "fabrik vault share private");
    return subtle.importKey("raw", k, "AES-GCM", false, ["encrypt", "decrypt"]);
  }
  async function openSharedKey(shared, privateKey, context) {
    context = need(context);
    var parts = String(shared || "").split(".");
    if (parts[0] !== "s1") throw new Error("This share is in a form the card doesn't know.");
    var kind = parts[1], once = await subtle.importKey("spki", unb64(parts[2]), CURVE, false, []), salt = unb64(parts[3]);
    try {
      if (kind === "a") {
        var kw = await wrapKey(privateKey, once, salt, context);
        return await subtle.unwrapKey("raw", unb64(parts[4]), kw, "AES-KW", { name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
      }
      var locked = parts.slice(4).join(".");
      var pk = await unlock(await aesFromKw(privateKey, once, salt), locked, context);
      return await subtle.importKey("pkcs8", pk, CURVE, true, ["deriveBits"]);
    } catch (e) {
      throw new Error("This login wasn't shared with your key.");
    }
  }

  // 26 characters, 130 bits, from a public key's SHA-256, in groups of five and one, for a person to compare by eye.
  async function fingerprint(publicKey) {
    var h = new Uint8Array(await subtle.digest("SHA-256", unb64(publicKey))), out = "", acc = 0, bits = 0, i = 0;
    while (out.length < 26) {
      if (bits < 5) { acc = (acc << 8) | h[i++]; bits += 8; }
      out += ALPHABET[(acc >> (bits - 5)) & 31]; bits -= 5;
    }
    return out.match(/.{1,5}/g).join(" ");
  }

  return {
    ROUNDS: ROUNDS, makeSecretKey: makeSecretKey, cleanSecretKey: cleanSecretKey, makeSalt: makeSalt, unlockKey: unlockKey,
    makeKeyPair: makeKeyPair, lockPrivate: lockPrivate, unlockPrivate: unlockPrivate, makeItemKey: makeItemKey,
    lockItem: lockItem, unlockItem: unlockItem, shareKey: shareKey, openSharedKey: openSharedKey, fingerprint: fingerprint,
  };
})();
