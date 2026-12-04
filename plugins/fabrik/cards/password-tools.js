// The Login card's password generator and strength check. make-card.ts puts this file into login.html where it says
// PASSWORD_TOOLS, after the word list, which defines WORDS. Nothing here leaves the browser: no library, no call.
//
// generate gives a password of random characters, or of words from WORDS joined with hyphens, with one capital and one
// digit for sites that demand them, and the bits each gives. strength estimates a typed password from its length and
// the kinds of character it uses, and calls it weak when it is short, common, repeats itself or holds the service or
// username. Strong is about 80 bits or more.
var PasswordTools = (function () {
  var LOWER = "abcdefghijkmnopqrstuvwxyz", UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ", DIGITS = "23456789", SYMBOLS = "!#$%&*+-=?@^_~";
  var STRONG = 80, FAIR = 50;
  // Passwords people choose most often, lowercased, from the published lists of breached passwords. A typed password
  // is weak when it is one of these, with or without digits and symbols added at its ends.
  var COMMON = ("123456 123456789 12345678 12345 1234567 1234567890 111111 000000 123123 654321 666666 121212 112233 " +
    "password passw0rd password1 pass qwerty qwertyuiop qwerty123 asdfgh asdfghjkl zxcvbnm 1q2w3e4r 1qaz2wsx abc123 abcdef " +
    "iloveyou admin administrator welcome login letmein master monkey dragon football baseball soccer hockey basketball " +
    "sunshine princess shadow superman batman michael charlie jessica ashley daniel jordan hunter killer trustno1 " +
    "starwars whatever freedom secret hello hello123 computer internet summer winter spring autumn changeme default " +
    "test test123 guest root user access flower cookie cheese pepper ginger chocolate banana orange purple yellow " +
    "loveme lovely love maggie buster tigger ranger thomas george harley hannah andrew matthew joshua robert " +
    "london liverpool chelsea arsenal manchester qazwsx 159753 987654321 a1b2c3 aa123456 zaq12wsx mustang " +
    "access14 biteme blink182 samsung google apple pokemon minecraft fortnite").split(" ");

  function below(n) {
    var limit = Math.floor(4294967296 / n) * n, x = new Uint32Array(1);
    do { globalThis.crypto.getRandomValues(x); } while (x[0] >= limit);
    return x[0] % n;
  }
  var log2 = function (x) { return Math.log(x) / Math.LN2; };

  // A password of random characters, 12 to 64, at least one of each set it uses, and its bits.
  function characters(length, symbols) {
    var sets = [LOWER, UPPER, DIGITS].concat(symbols ? [SYMBOLS] : []), all = sets.join(""), out = [];
    var n = Math.min(64, Math.max(12, Math.floor(Number(length) || 24)));
    sets.forEach(function (s) { out.push(s[below(s.length)]); });
    while (out.length < n) out.push(all[below(all.length)]);
    for (var i = out.length - 1; i > 0; i--) { var j = below(i + 1), t = out[i]; out[i] = out[j]; out[j] = t; }
    return { password: out.join(""), bits: Math.floor(n * log2(all.length)) };
  }
  // A passphrase of 4 to 8 words from WORDS, joined with hyphens, one word capitalised and one digit after one word.
  // Its bits count the words and the digit, not where the capital and digit went.
  function words(count) {
    var list = WORDS, n = Math.min(8, Math.max(4, Math.floor(Number(count) || 5))), out = [];
    for (var i = 0; i < n; i++) out.push(list[below(list.length)]);
    var cap = below(n), dig = below(n);
    out[cap] = out[cap].charAt(0).toUpperCase() + out[cap].slice(1);
    out[dig] = out[dig] + String(below(10));
    return { password: out.join("-"), bits: Math.floor(n * log2(list.length) + log2(10)) };
  }

  // The bits a typed password gives at most, from its length and the kinds of character in it.
  function poolBits(pw) {
    var pool = 0;
    if (/[a-z]/.test(pw)) pool += 26;
    if (/[A-Z]/.test(pw)) pool += 26;
    if (/[0-9]/.test(pw)) pool += 10;
    if (/[^A-Za-z0-9]/.test(pw)) pool += 33;
    var chars = Array.from(pw);
    // A password that repeats itself counts as long as its distinct characters, at most.
    var distinct = new Set(chars).size, length = Math.min(chars.length, distinct * 2);
    return pool ? length * log2(pool) : 0;
  }
  // How strong a typed password is: { rating: "weak" | "fair" | "strong", bits, reason }, with the reason a weak one is.
  function strength(pw, context) {
    pw = String(pw || "");
    var bits = Math.floor(poolBits(pw)), core = pw.toLowerCase().replace(/^[^a-z]+|[^a-z]+$/g, "");
    var lower = pw.toLowerCase(), reason = "";
    var own = ((context && [context.service, context.username]) || []).map(function (v) { return String(v || "").toLowerCase(); })
      .reduce(function (all, v) { return all.concat(v.split(/[^a-z0-9]+/)); }, []).filter(function (v) { return v.length >= 4; });
    if (pw.length < 12) reason = "it's shorter than 12 characters";
    else if (COMMON.indexOf(lower) >= 0 || COMMON.indexOf(core) >= 0) reason = "it's one of the passwords people choose most";
    else if (own.some(function (v) { return lower.indexOf(v) >= 0; })) reason = "it holds the service or username";
    else if (new Set(Array.from(pw)).size < pw.length / 3) reason = "it repeats the same few characters";
    else if (bits < FAIR) reason = "it uses too few kinds of character for its length";
    if (reason) return { rating: "weak", bits: Math.min(bits, FAIR - 1), reason: reason };
    return { rating: bits >= STRONG ? "strong" : "fair", bits: bits, reason: "" };
  }

  return { characters: characters, words: words, strength: strength, STRONG: STRONG, FAIR: FAIR };
})();
