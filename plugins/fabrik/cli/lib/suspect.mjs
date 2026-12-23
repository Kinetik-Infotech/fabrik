const SUFFIXES = "com|net|org|info|biz|io|co|uk|us|eu|de|fr|nl|es|it|ru|cn|in|au|ca|jp|br|xyz|top|online|site|shop|store|app|dev|me|ly|link|click|live|support|help|login|secure|account|services|cloud|tech|ai|gg|tk|ml|ga|cf|gq|pw|cc|su|ws";
const WEB = new RegExp(String.raw`\b(?:https?|hxxps?|ftp)://\S+|\bwww\.\S+|(?<![@\w.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:${SUFFIXES})\b(?:[/?#:]\S*)?`, "gi");

export function noWebAddresses(text) {
  if (typeof text !== "string") return text ?? null;
  return text.replace(WEB, "a web address");
}

export function bareAddress(sender) {
  const text = String(sender ?? "");
  const found = /<\s*([^<>\s@]+@[^<>\s@]+)\s*>/.exec(text) ?? /([^\s<>"',;:()]+@[^\s<>"',;:()]+)/.exec(text);
  return found ? found[1] : noWebAddresses(text);
}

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
