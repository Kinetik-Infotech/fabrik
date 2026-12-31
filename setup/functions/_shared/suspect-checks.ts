import { assertEquals } from "jsr:@std/assert@1";
import { domainOf, headersOf, isSpam, lookAlike, suspectReasons, type MailFacts, provenDomain } from "./suspect.ts";

const KNOWN = ["example.com", "example.co.uk"];
const h = (key: string, value: string) => ({ key, value });
const checks = (m: MailFacts) => suspectReasons(m, KNOWN).map((r) => r.check);

Deno.test("six made-up messages are each suspect, each for its own reason", () => {
  assertEquals(checks({ from: "pay@invoices.test", headers: [h("authentication-results", "mx.example.net; dkim=none; spf=pass smtp.mailfrom=invoices.test; dmarc=fail (p=reject) header.from=invoices.test")] }), ["authentication"]);
  assertEquals(checks({ from: "pay@invoices.test", headers: [
    h("authentication-results", "mx.example.net; dkim=none; spf=softfail smtp.mailfrom=invoices.test; dmarc=fail header.from=invoices.test"),
    h("authentication-results", "invoices.test; dkim=pass; spf=pass; dmarc=pass"),
  ] }), ["authentication"]);
  assertEquals(checks({ from: "deals@shop.test", headers: [], flags: new Set(["\\Seen", "$Junk"]) }), ["spam"]);
  assertEquals(checks({ from: "director@corp.test", replyTo: ["director.office@freemail.test"], headers: [] }), ["reply_to"]);
  assertEquals(checks({ from: "Ann Lee <ann@examp1e.com>", headers: [] }), ["look_alike"]);
  assertEquals(checks({ from: "alerts@bank.test", headers: [], html: '<p>Sign in at <a href="https://login.other.test/x">https://www.bank.test/sign-in</a>.</p>' }), ["link"]);
});

Deno.test("a clean message, and one with no Authentication-Results header, are not suspect", () => {
  assertEquals(checks({
    from: "Ann Lee <ann@example.com>", replyTo: ["ann@example.com"], headers: [h("authentication-results", "mx.example.net; dkim=pass header.d=example.com; spf=pass; dmarc=pass")],
    html: '<a href="https://www.example.com/survey">example.com/survey</a> and <a href="https://example.com/x">the survey</a>',
  }), []);
  assertEquals(checks({ from: "ann@example.com", headers: [h("subject", "Tides")] }), []);
});

Deno.test("spf=fail is suspect only without a dkim=pass, and a result inside a comment is not read", () => {
  assertEquals(checks({ from: "a@x.test", headers: [h("authentication-results", "mx.example.net; spf=fail; dkim=pass")] }), []);
  assertEquals(checks({ from: "a@x.test", headers: [h("authentication-results", "mx.example.net; spf=fail; dkim=none")] }), ["authentication"]);
  assertEquals(checks({ from: "a@x.test", headers: [h("authentication-results", "mx.example.net; spf=pass (dmarc=fail said someone)")] }), []);
});

Deno.test("X-Spam-Flag YES and the Junk keyword are the server's spam mark", () => {
  const reasons = suspectReasons({ from: "a@x.test", headers: [h("x-spam-flag", " yes ")] }, KNOWN);
  assertEquals(isSpam(reasons), true);
  assertEquals(checks({ from: "a@x.test", headers: [], flags: ["Junk"] }), ["spam"]);
  assertEquals(checks({ from: "a@x.test", headers: [h("x-spam-flag", "NO")] }), []);
});

Deno.test("a Reply-To on another domain is not suspect when the person has written to one of the two, or to no one yet", () => {
  assertEquals(checks({ from: "ann@example.com", replyTo: ["ann@helpdesk.test"], headers: [] }), []);
  assertEquals(checks({ from: "ann@lists.test", replyTo: ["team@example.co.uk"], headers: [] }), []);
  assertEquals(suspectReasons({ from: "director@corp.test", replyTo: ["director.office@freemail.test"], headers: [] }, []), []);
  assertEquals(checks({ from: "ann@mail.corp.test", replyTo: ["ann@corp.test"], headers: [] }), []);
});

Deno.test("a look-alike domain is within two letters or one look-alike character, and never a domain the person wrote to", () => {
  assertEquals(lookAlike("exampl.co.uk", KNOWN), "example.co.uk");
  assertEquals(lookAlike("exarnple.com", KNOWN), "example.com");
  assertEquals(lookAlike("xn--exmple-cua.com", KNOWN), "example.com");
  assertEquals(lookAlike("mail.example.com", KNOWN), null);
  assertEquals(lookAlike("simple.test", KNOWN), null);
  assertEquals(lookAlike("abd.test", ["abc.test"]), null);
});

Deno.test("no reason names a web address", () => {
  const all = suspectReasons({
    from: "x@examp1e.com", replyTo: ["y@other.test"], flags: ["$Junk"], headers: [h("authentication-results", "mx.example.net; dmarc=fail")],
    html: '<a href="https://evil.test/">https://example.com</a>',
  }, KNOWN);
  assertEquals(all.map((r) => r.check), ["authentication", "spam", "reply_to", "look_alike", "link"]);
  for (const r of all) assertEquals(/\b[a-z0-9-]+\.(com|test|net|uk)\b|https?:/i.test(r.why), false);
});

Deno.test("headers read from mailparser's lines keep their order, in lower case, unfolded", () => {
  assertEquals(headersOf([{ key: "authentication-results", line: "Authentication-Results: mx.example.net;\r\n\tdmarc=fail" }, { key: "x-spam-flag", line: "X-Spam-Flag: YES" }]),
    [h("authentication-results", "mx.example.net; dmarc=fail"), h("x-spam-flag", "YES")]);
});

Deno.test("a punycode domain that decodes to no letter is kept as written, and the check goes on", () => {
  assertEquals(domainOf("pay@xn--gb12mx4y6vj.test"), "xn--gb12mx4y6vj.test");
  assertEquals(suspectReasons({ from: "pay@xn--gb12mx4y6vj.test", headers: [] }, KNOWN), []);
  assertEquals(domainOf("pay@xn--q7_.test"), "xn--q7_.test");
  assertEquals(domainOf("pay@xn--mnchen-3ya.test"), "münchen.test");
});

Deno.test("a sender's domain is proven only by one DMARC pass, with its domain, in the receiving server's own header", () => {
  const top = (value: string) => [{ key: "authentication-results", value }];
  assertEquals(provenDomain(top("mx.example.net; dkim=pass header.d=example.com; spf=pass; dmarc=pass (p=none) header.from=Example.com")), "example.com");
  assertEquals(provenDomain([]), null);
  assertEquals(provenDomain(null), null);
  assertEquals(provenDomain(top("mx.example.net; dkim=pass header.d=other.test; spf=pass smtp.mailfrom=other.test")), null);
  assertEquals(provenDomain(top("mx.example.net; dkim=pass; spf=pass; dmarc=none header.from=example.com")), null);
  assertEquals(provenDomain(top("mx.example.net; dmarc=fail header.from=example.com")), null);
  assertEquals(provenDomain(top("mx.example.net; dmarc=pass")), null);
  assertEquals(provenDomain(top("mx.example.net; dmarc=pass header.from=example.com; dmarc=fail header.from=example.com")), null);
  assertEquals(provenDomain(top("mx.example.net; dmarc=pass header.from=example.com header.from=other.test")), null);
  assertEquals(provenDomain(top("mx.example.net; spf=pass (dmarc=pass header.from=example.com)")), null);
  assertEquals(provenDomain(top("mx.example.net; spf=pass (a (b) dmarc=pass header.from=example.com)")), null);
  assertEquals(provenDomain(top("mx.example.net; spf=pass ( dmarc=pass header.from=example.com")), null);
  assertEquals(provenDomain(top('mx.example.net; spf=pass reason="x; dmarc=pass header.from=example.com"')), null);
  assertEquals(provenDomain(top("mx.example.net; spf=pass (a \\) ; dmarc=pass header.from=example.com")), null);
  assertEquals(provenDomain(top("mx.example.net; dmarc=bestguesspass action=none header.from=example.com")), null);
  assertEquals(provenDomain(top("mx.example.net; dmarc=pass policy.header.from=other.test header.from=example.com")), "example.com");
  assertEquals(provenDomain(top("spf=pass (sender IP is 192.0.2.1) smtp.mailfrom=example.com; dkim=pass (signature was verified) header.d=example.com;dmarc=pass action=none header.from=example.com;compauth=pass reason=100")), "example.com");
  assertEquals(provenDomain(top("mx.example.net; spf=pass smtp.mailfrom=a dmarc=pass header.from=example.com")), null);
  assertEquals(provenDomain([...top("mx.example.net; spf=pass"), ...top("example.com; dmarc=pass header.from=example.com")]), null);
});
