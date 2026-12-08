// Which WhatsApp messages are kept, and the record kept for each. Lifted from maxy-lite's
// channels/whatsapp/handler.mjs. maxy-lite kept direct messages from others and the self-chat; a chat file here keeps
// both sides of every direct chat and every group, so the person's own messages are kept too. Status updates,
// channels, reactions, stickers and protocol messages are left out.

/** The user part of a JID ("447…@s.whatsapp.net", "447…:12@…", "123@lid") as a bare id. */
export function jidUser(jid) {
  return typeof jid === "string" ? jid.split("@")[0].split(":")[0] : "";
}

/** A person's JID as WhatsApp's own lookups key it: no device suffix, and a hosted number or LID as a plain one. Live
 * messages arrive this way; messages from the phone's history don't. */
export function bareJid(jid) {
  if (typeof jid !== "string" || !jid.includes("@")) return "";
  const [user, server] = jid.split("@");
  const plainServer = { "c.us": "s.whatsapp.net", hosted: "s.whatsapp.net", "hosted.lid": "lid" }[server] ?? server;
  return `${user.split(":")[0]}@${plainServer}`;
}

/** Whether a JID is a phone number's, as opposed to a LID, WhatsApp's internal id for a person. */
export const isPhone = jid => typeof jid === "string" && jid.endsWith("@s.whatsapp.net");
/** Whether a JID is a LID. */
export const isLid = jid => typeof jid === "string" && jid.endsWith("@lid");

/** Which kind of chat a JID is: "direct", "group", or null for anything else. */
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

/** A message's text, or the photo, video, voice note or document it carries. Anything else is { text: null, media: null }. */
export function extractContent(message) {
  if (!message) return { text: null, media: null };
  // A disappearing or view-once message wraps the real one.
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

/** A name safe on one line of Markdown: no newlines, no brackets or asterisks, at most 64 characters. */
export function cleanName(name) {
  const clean = String(name ?? "").replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, " ").replace(/[[\]*_`<>]/g, "").trim().slice(0, 64);
  // Me is the person alone: triage reads a line from Me as a message they sent. A contact who calls themselves Me, in any
  // case or width, or with letters that only look like it, is saved as Me (contact).
  return notMe(clean);
}

/** A contact's name that never reads as Me, the person alone: Me, in any case or width, or with letters that only look
 * like it, gains " (contact)". */
export function notMe(name) {
  const text = String(name ?? "");
  return /^\s*[mм𝐦ｍ][eеｅ𝐞]\s*$/iu.test(text.normalize("NFKC")) ? `${text.trim()} (contact)` : text;
}

/** "keep" for a message the chat file holds, else "ignore". */
export function classifyInbound(waMessage) {
  const key = waMessage?.key;
  if (!key || typeof key.id !== "string") return "ignore";
  if (!chatKind(key.remoteJid)) return "ignore";
  const { text, media } = extractContent(waMessage.message);
  if (text === null && media === null) return "ignore";
  return "keep";
}

/**
 * The record kept for one message, or null for one that isn't kept:
 * { id, chat, alt, kind, number, from, sender, senderAlt, fromMe, at, text, media }. `chat` is the chat's JID, `alt` its
 * other JID in a direct chat (its LID or its phone number) when WhatsApp gives it, `number` the other person's phone
 * number in a direct chat when WhatsApp gives it, and `at` the time in milliseconds.
 *
 * `sender` is the sender's JID and `senderAlt` their other one, both empty for the person's own messages. `from` is the
 * name the sender gave WhatsApp, else their phone number, else empty: a sender WhatsApp names only by a LID has no
 * number here, since a LID is an internal id and not a phone number. The check fills it in from the names and numbers
 * it has learnt.
 */
export function formatInbound(waMessage) {
  if (classifyInbound(waMessage) === "ignore") return null;
  const key = waMessage.key;
  const chat = key.remoteJid;
  const kind = chatKind(chat);
  const { text, media } = extractContent(waMessage.message);
  const phoneJid = [chat, key.remoteJidAlt].find(j => typeof j === "string" && j.endsWith("@s.whatsapp.net"));
  // A message from the phone's history names its group sender in its own `participant`, and leaves the key's empty.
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

/** The line a photo, video, voice note or document leaves in the file: its kind, its name and its caption. */
export function mediaNote(media) {
  return [`[${media.type}]`, media.fileName, media.caption].filter(Boolean).join(" ");
}
