export function jidUser(jid) {
  return typeof jid === "string" ? jid.split("@")[0].split(":")[0] : "";
}

export function bareJid(jid) {
  if (typeof jid !== "string" || !jid.includes("@")) return "";
  const [user, server] = jid.split("@");
  const plainServer = { "c.us": "s.whatsapp.net", hosted: "s.whatsapp.net", "hosted.lid": "lid" }[server] ?? server;
  return `${user.split(":")[0]}@${plainServer}`;
}

export const isPhone = jid => typeof jid === "string" && jid.endsWith("@s.whatsapp.net");
export const isLid = jid => typeof jid === "string" && jid.endsWith("@lid");

export function chatKind(jid) {
  if (typeof jid !== "string") return null;
  if (jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid")) return "direct";
  if (jid.endsWith("@g.us")) return "group";
  return null;
}

function mediaContent(type, node, { hasFileName = false } = {}) {
  const caption = typeof node?.caption === "string" ? node.caption : "";
  const media = { type, caption };
  if (hasFileName) media.fileName = typeof node?.fileName === "string" ? node.fileName : "";
  return { text: caption, media };
}

export function extractContent(message) {
  if (!message) return { text: null, media: null };
  const inner = message.ephemeralMessage?.message ?? message.viewOnceMessage?.message ?? message.viewOnceMessageV2?.message
    ?? message.documentWithCaptionMessage?.message;
  if (inner) return extractContent(inner);
  if (typeof message.conversation === "string") return { text: message.conversation, media: null };
  if (typeof message.extendedTextMessage?.text === "string") return { text: message.extendedTextMessage.text, media: null };
  if (message.imageMessage) return mediaContent("photo", message.imageMessage);
  if (message.documentMessage) return mediaContent("document", message.documentMessage, { hasFileName: true });
  if (message.videoMessage) return mediaContent("video", message.videoMessage);
  if (message.audioMessage) return mediaContent(message.audioMessage.ptt ? "voice note" : "audio", message.audioMessage);
  return { text: null, media: null };
}

export function cleanName(name) {
  const clean = String(name ?? "").replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, " ").replace(/[[\]*_`<>]/g, "").trim().slice(0, 64);
  return notMe(clean);
}

export function notMe(name) {
  const text = String(name ?? "");
  return /^\s*[mм𝐦ｍ][eеｅ𝐞]\s*$/iu.test(text.normalize("NFKC")) ? `${text.trim()} (contact)` : text;
}

export function classifyInbound(waMessage) {
  const key = waMessage?.key;
  if (!key || typeof key.id !== "string") return "ignore";
  if (!chatKind(key.remoteJid)) return "ignore";
  const { text, media } = extractContent(waMessage.message);
  if (text === null && media === null) return "ignore";
  return "keep";
}

export function formatInbound(waMessage) {
  if (classifyInbound(waMessage) === "ignore") return null;
  const key = waMessage.key;
  const chat = key.remoteJid;
  const kind = chatKind(chat);
  const { text, media } = extractContent(waMessage.message);
  const phoneJid = [chat, key.remoteJidAlt].find(j => typeof j === "string" && j.endsWith("@s.whatsapp.net"));
  const sender = key.fromMe ? "" : kind === "group" ? bareJid(key.participant || waMessage.participant) : chat ?? "";
  const senderAlt = key.fromMe ? "" : kind === "group" ? bareJid(key.participantAlt) : key.remoteJidAlt ?? "";
  const senderPhone = [sender, senderAlt].find(isPhone);
  const from = key.fromMe ? "Me" : cleanName(waMessage.pushName) || (senderPhone ? `+${jidUser(senderPhone)}` : "");
  const seconds = Number(waMessage.messageTimestamp?.toString?.() ?? waMessage.messageTimestamp ?? 0);
  const alt = kind === "direct" && chatKind(key.remoteJidAlt) === "direct" && key.remoteJidAlt !== chat ? key.remoteJidAlt : "";
  return {
    id: key.id, chat, alt, kind, number: kind === "direct" && phoneJid ? jidUser(phoneJid) : "", from,
    sender: typeof sender === "string" ? sender : "", senderAlt: typeof senderAlt === "string" ? senderAlt : "", fromMe: !!key.fromMe,
    at: seconds > 0 ? seconds * 1000 : Date.now(), text: text ?? "", media,
  };
}

export function mediaNote(media) {
  return [`[${media.type}]`, media.fileName, media.caption].filter(Boolean).join(" ");
}
