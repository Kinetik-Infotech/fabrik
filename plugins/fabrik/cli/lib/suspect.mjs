// How a suspect new item, an email that looks like phishing, is shown: by the sender's address, not the name they gave,
// and with no web address in anything the card shows, so the person is never offered a link from it. The changes hook
// applies it to what it gives the agent. The connector's show_card applies the same rules to a card's data.

// A web address: one with its scheme or www., or a bare domain under a suffix web addresses use, with any path. A
// file name such as Draft.docx, and the domain of an email address, are not taken for one.
const SUFFIXES = "com|net|org|info|biz|io|co|uk|us|eu|de|fr|nl|es|it|ru|cn|in|au|ca|jp|br|xyz|top|online|site|shop|store|app|dev|me|ly|link|click|live|support|help|login|secure|account|services|cloud|tech|ai|gg|tk|ml|ga|cf|gq|pw|cc|su|ws";
const WEB = new RegExp(String.raw`\b(?:https?|hxxps?|ftp)://\S+|\bwww\.\S+|(?<![@\w.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:${SUFFIXES})\b(?:[/?#:]\S*)?`, "gi");

/** A text with each web address in it written as "a web address", or null for no text. */
export function noWebAddresses(text) {
  if (typeof text !== "string") return text ?? null;
  return text.replace(WEB, "a web address");
}

/** The address in a sender such as "Ann Lee <ann@example.com>", without the name the sender gave, or the text with its
 *  web addresses taken out when it holds no address. */
export function bareAddress(sender) {
  const text = String(sender ?? "");
  const found = /<\s*([^<>\s@]+@[^<>\s@]+)\s*>/.exec(text) ?? /([^\s<>"',;:()]+@[^\s<>"',;:()]+)/.exec(text);
  return found ? found[1] : noWebAddresses(text);
}

/** A new item as the card shows it: a suspect one by its sender's address, with no web address in its summary, why,
 *  reasons, the names of the files it updates or its attachments' names. On the card itself, card true, its saved
 *  attachments' paths hold none either; the hook keeps each path, so the agent can offer to delete the file. Any other
 *  item as it is. */
export function shownItem(item, { card = false } = {}) {
  if (!item || item.class !== "suspect") return item;
  return {
    ...item,
    from_or_title: bareAddress(item.from_or_title),
    summary: noWebAddresses(item.summary),
    why: noWebAddresses(item.why),
    reasons: (Array.isArray(item.reasons) ? item.reasons : []).map(noWebAddresses).filter(r => typeof r === "string" && r.trim()),
    related: (Array.isArray(item.related) ? item.related : []).map(r => r && typeof r === "object" ? { ...r, name: noWebAddresses(r.name) } : r),
    attachments: (Array.isArray(item.attachments) ? item.attachments : []).map(a => !a || typeof a !== "object" ? a : {
      ...a, filename: noWebAddresses(a.filename), ...(card && typeof a.path === "string" ? { path: noWebAddresses(a.path) } : {}),
    }),
  };
}
