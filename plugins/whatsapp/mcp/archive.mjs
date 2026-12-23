import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { jidUser, mediaNote, cleanName } from "./handler.mjs";

export const FOLDER = "whatsapp";
const CHATS = "chats.json";
export const MONTHS = "months.json";
export const TITLED = "titled.json";
export const FILE_LIMIT = 1024 * 1024;
const ID = /^- .* <!-- wa:([A-Za-z0-9_.-]+) -->$/gm;
const CHAT = /^<!-- wa-chat:(\S+) -->$/m;
const DAY = /^## (\d{4}-\d{2}-\d{2})\s*$/;

export function when(at, timeZone) {
  const text = new Date(at).toLocaleString("sv-SE", { timeZone, hour12: false });
  const [day, clock] = text.split(" ");
  return { day, time: clock.slice(0, 5) };
}

export function plain(text) {
  return String(text).replace(/\r\n|[\r\n\v\f\u0085\u2028\u2029]/g, "\n").replace(/<!--/g, "<!- -").replace(/-->/g, "- ->");
}

export const oneLine = text => plain(text).replace(/\n+/g, " ");

export const safeId = id => String(id).replace(/[^A-Za-z0-9_.-]/g, "_");

export function senderName(m) {
  if (m.fromMe) return "Me";
  const name = cleanName(m.from);
  if (name) return name;
  const id = jidUser(m.sender);
  return id ? `Unknown (WhatsApp id ${id})` : "Unknown";
}

export function entry(m, timeZone) {
  const body = plain([m.text && !m.media ? m.text : "", m.media ? mediaNote(m.media) : ""].filter(Boolean).join(" ").trim()) || "(no text)";
  const [first, ...rest] = body.split("\n");
  return [`- ${when(m.at, timeZone).time} **${oneLine(senderName(m))}:** ${first} <!-- wa:${safeId(m.id)} -->`, ...rest.map(line => `  ${line}`)].join("\n");
}

export const ARCHIVED = "<!-- wa-archived -->";

export function withArchived(text, archived) {
  if (typeof text !== "string") return text;
  const lines = text.split("\n");
  const firstDay = lines.findIndex(l => DAY.test(l));
  const end = firstDay === -1 ? lines.length : firstDay;
  const head = lines.slice(0, end).filter(l => l !== ARCHIVED);
  if (archived) {
    const chat = head.findIndex(l => CHAT.test(l));
    head.splice(chat === -1 ? Math.min(1, head.length) : chat + 1, 0, ARCHIVED);
  }
  return [...head, ...lines.slice(end)].join("\n");
}

export const chatIn = text => CHAT.exec(String(text ?? ""))?.[1] ?? null;

export const idsIn = text => new Set([...String(text ?? "").matchAll(ID)].map(x => x[1]));

export function chatTitle(records, groupName) {
  const first = records[0];
  if (first.kind === "group") return { title: `WhatsApp group: ${cleanName(groupName) || jidUser(first.chat)}`, name: cleanName(groupName) || `group ${jidUser(first.chat)}` };
  const theirs = records.find(r => !r.fromMe && r.from && !r.from.startsWith("+"))?.from;
  const number = records.find(r => r.number)?.number;
  const name = theirs || (number ? `+${number}` : `chat ${jidUser(first.chat)}`);
  return { title: `WhatsApp: ${name}${theirs && number ? ` (+${number})` : ""}`, name };
}

export const STORAGE_KEY = /^[A-Za-z0-9_/!.*'() &$=@;:+,?-]+$/;
export const validKey = path => typeof path === "string" && STORAGE_KEY.test(path);

export function fileName(name) {
  return String(name ?? "").normalize("NFKD").replace(/\p{M}+/gu, "")
    .replace(/[\u2018\u2019\u201a\u201b\u2032]/g, "'").replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[^A-Za-z0-9_!.'() &$=@;+,-]+/g, " ").replace(/\s+/g, " ").replace(/^[ .]+|[ .]+$/g, "").slice(0, 80).replace(/[ .]+$/, "");
}

function items(lines) {
  const out = [];
  for (const line of lines) {
    if (line.startsWith("- ")) out.push([line]);
    else if (out.length && (line.trim() || line.startsWith("  "))) out[out.length - 1].push(line);
  }
  return out.map(lines => ({ time: /^- (\d{2}:\d{2})/.exec(lines[0])?.[1] ?? "", text: lines.join("\n") }));
}

function parseChat(text) {
  const head = [];
  const days = new Map();
  let current = null;
  for (const line of String(text).split("\n")) {
    const day = DAY.exec(line);
    if (day) { current = day[1]; if (!days.has(current)) days.set(current, []); continue; }
    if (current) days.get(current).push(line);
    else head.push(line);
  }
  return { head, days };
}

function renderChat(head, days) {
  const top = [...head];
  while (top.length && !top[top.length - 1].trim()) top.pop();
  const out = [...top, ""];
  for (const day of [...days.keys()].sort()) {
    const sorted = items(days.get(day)).map((x, i) => ({ ...x, i })).sort((a, b) => a.time.localeCompare(b.time) || a.i - b.i);
    out.push(`## ${day}`, "", ...sorted.map(x => x.text), "");
  }
  return out.join("\n");
}

const newFile = (title, chat) => `# ${oneLine(title)}\n${chat ? `<!-- wa-chat:${chat} -->\n` : ""}`;

export function mergeChat(existing, title, records, { timeZone, chat } = {}) {
  const have = idsIn(existing);
  const named = existing === null ? existing : nameUnknown(existing, records);
  const fresh = [...records].filter(m => !have.has(safeId(m.id))).sort((a, b) => a.at - b.at);
  const unique = fresh.filter((m, i) => fresh.findIndex(o => o.id === m.id) === i);
  if (!unique.length && existing !== null) return { text: named, added: 0 };
  existing = named;
  const { head, days } = parseChat(existing ?? newFile(title, chat));
  for (const m of unique) {
    const { day } = when(m.at, timeZone);
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(...entry(m, timeZone).split("\n"));
  }
  return { text: renderChat(head, days), added: unique.length };
}

export function nameUnknown(text, records) {
  const known = new Map();
  for (const m of records) { const who = senderName(m); if (m.from || who !== "Unknown") known.set(safeId(m.id), { who, named: !!m.from }); }
  if (!known.size) return text;
  return String(text).replace(/^(- \d{2}:\d{2} \*\*)(Unknown(?: \(WhatsApp id [^)]*\))?)(:\*\* .*<!-- wa:([A-Za-z0-9_.-]+) -->)$/gm,
    (line, start, label, rest, id) => {
      const k = known.get(id);
      if (!k || (!k.named && label !== "Unknown")) return line;
      return `${start}${oneLine(k.who)}${rest}`;
    });
}

export function mergeDays(existing, title, more, { chat } = {}) {
  const have = idsIn(existing);
  const { head, days } = parseChat(existing ?? newFile(title, chat));
  let added = 0;
  for (const [day, lines] of more) {
    const fresh = items(lines).filter(x => { const id = /<!-- wa:([A-Za-z0-9_.-]+) -->$/m.exec(x.text)?.[1]; return !id || !have.has(id); });
    if (!fresh.length) continue;
    if (!days.has(day)) days.set(day, []);
    for (const x of fresh) days.get(day).push(...x.text.split("\n"));
    added += fresh.length;
  }
  return { text: added || existing === null ? renderChat(head, days) : existing, added };
}


function readJson(file) {
  try { const map = JSON.parse(readFileSync(file, "utf8")); return map && typeof map === "object" ? map : {}; }
  catch { return {}; }
}

function writeJson(file, map) {
  const temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(map, null, 1), { mode: 0o600 });
  renameSync(temp, file);
}

export const readChats = dir => readJson(join(dir, CHATS));
const writeChats = (dir, map) => writeJson(join(dir, CHATS), map);

const daySize = (day, lines) => Buffer.byteLength(`## ${day}\n\n${lines.join("\n")}\n`, "utf8");

export function packDays(days, room) {
  const runs = [];
  let run = null;
  let size = 0;
  for (const [day, lines] of days) {
    const n = daySize(day, lines);
    if (!run || size + n > room || run[0][0].slice(0, 7) !== day.slice(0, 7)) { run = []; size = 0; runs.push(run); }
    run.push([day, lines]);
    size += n;
  }
  return runs;
}

export function chatKey(m, map) {
  const names = [m.chat, m.alt].filter(Boolean);
  const order = Object.keys(map);
  const mapped = names.filter(n => map[n]).sort((a, b) => order.indexOf(a) - order.indexOf(b));
  return mapped[0] ?? names.find(n => n.endsWith("@s.whatsapp.net")) ?? m.chat;
}

export function withGroupName(text, chat, name) {
  const named = cleanName(name);
  const bare = `# WhatsApp group: ${jidUser(chat)}`;
  if (!named || typeof text !== "string") return text;
  const [first, ...rest] = text.split("\n");
  if (first !== bare && !first.startsWith(`${bare}, `)) return text;
  return [`# WhatsApp group: ${oneLine(named)}${first.slice(bare.length)}`, ...rest].join("\n");
}

export function namesToGive(dir, groupNames) {
  const done = readJson(join(dir, TITLED));
  return Object.entries(readChats(dir)).some(([chat, path]) =>
    chat.endsWith("@g.us") && cleanName(groupNames?.[chat]) && !done[chat] && path.startsWith(`${FOLDER}/group ${jidUser(chat)}`));
}

export async function saveChats(records, groupNames, { dir, files, timeZone, limit = FILE_LIMIT }) {
  const map = readChats(dir);
  const months = readJson(join(dir, MONTHS));
  for (const [chat, path] of Object.entries(map)) if (!validKey(path)) delete map[chat];
  for (const [chat, v] of Object.entries(months)) if (Array.isArray(v?.parts) && v.parts.some(p => !validKey(p.file))) delete months[chat];
  const keepMonths = () => writeJson(join(dir, MONTHS), months);
  const dayOf = m => when(m.at, timeZone).day;
  const partsOf = chat => (Array.isArray(months[chat]?.parts) ? months[chat] : (months[chat] = { until: "", parts: [] }));
  const takenBy = chat => new Set([
    ...Object.entries(map).filter(([other, file]) => other !== chat && file !== map[chat]).map(([, file]) => file),
    ...Object.entries(months).filter(([other]) => other !== chat).flatMap(([, v]) => (Array.isArray(v?.parts) ? v.parts.map(p => p.file) : [])),
  ]);
  const newPart = async (chat, path, month) => {
    const taken = takenBy(chat);
    taken.add(path);
    for (const p of partsOf(chat).parts) taken.add(p.file);
    const base = path.replace(/\.md$/, "");
    const stems = [base, `${base} ${jidUser(chat)}`];
    const names = [...stems.map(stem => `${stem} ${month}`), ...Array.from({ length: 30 }, (_, i) => stems.map(stem => `${stem} ${month} ${i + 2}`)).flat()];
    for (const file of names.map(n => `${n}.md`)) {
      if (taken.has(file)) continue;
      const there = await files.read(file);
      if (there === null || chatIn(there) === chat) return { file, existing: there };
    }
    throw new Error(`no free file name for ${month} of the chat ${chat}`);
  };
  const addParts = async (chat, path, title, runs) => {
    for (const run of runs) {
      const month = run[0][0].slice(0, 7);
      const { file, existing } = await newPart(chat, path, month);
      const book = partsOf(chat);
      book.parts.push({ from: run[0][0], file });
      book.parts.sort((a, b) => a.from.localeCompare(b.from));
      keepMonths();
      const merged = mergeDays(existing, `${title}, ${month}`, new Map(run), { chat });
      if (merged.added || existing === null) await files.write(file, merged.text);
    }
  };
  const partFor = (chat, day) => {
    const { until, parts } = partsOf(chat);
    if (!parts.length || day >= until) return null;
    return [...parts].reverse().find(p => p.from <= day) ?? parts[0];
  };

  const byChat = new Map();
  const joins = new Map();
  for (const m of records) {
    const key = chatKey(m, map);
    if (!byChat.has(key)) byChat.set(key, []);
    byChat.get(key).push(m);
    for (const other of [m.chat, m.alt]) {
      if (!other || other === key || !map[key] || !map[other] || map[other] === map[key]) continue;
      if (!joins.has(key)) joins.set(key, new Map());
      joins.get(key).set(other, map[other]);
    }
  }
  const saved = [];
  const chats = [];
  const failed = [];
  const joined = [];
  const titled = [];
  for (const [chat, list] of byChat) {
    const { title, name } = chatTitle(list, groupNames?.[chat]);
    const archived = list.some(m => m.archived === true);
    let path = map[chat];
    try {
      let existing = path ? await files.read(path) : null;
      if (!path || (existing !== null && chatIn(existing) !== chat)) {
        const taken = takenBy(chat);
        const id = jidUser(chat);
        const base = fileName(name) || `${list[0].kind === "group" ? "group" : "chat"} ${id}`;
        const stem = base.includes(id) ? base : `${base} ${id}`;
        const names = [base, ...(stem === base ? [] : [stem]), ...Array.from({ length: 20 }, (_, i) => `${stem} ${i + 2}`)];
        path = null;
        for (const candidate of names.map(n => `${FOLDER}/${n}.md`)) {
          if (taken.has(candidate)) continue;
          const there = await files.read(candidate);
          if (there === null || chatIn(there) === chat) { path = candidate; existing = there; break; }
        }
        if (!path) throw new Error(`no free file name for the chat ${name}`);
        map[chat] = path;
        writeChats(dir, map);
      }
      const before = existing;
      if (list[0].kind === "group") existing = withGroupName(existing, chat, groupNames?.[chat]);
      const joining = [...(joins.get(chat) ?? [])].filter(([, file]) => file !== path);
      for (const [, file] of joining) {
        const other = await files.read(file);
        if (other !== null) existing = mergeDays(existing, title, parseChat(other).days, { chat }).text;
      }
      let added = 0;
      const toParts = new Map();
      const toMain = [];
      for (const m of list) {
        const part = partFor(chat, dayOf(m));
        if (!part) { toMain.push(m); continue; }
        if (!toParts.has(part.file)) toParts.set(part.file, []);
        toParts.get(part.file).push(m);
      }
      for (const [file, recs] of toParts) {
        const was = await files.read(file);
        const merged = mergeChat(was, `${title}, ${dayOf(recs[0]).slice(0, 7)}`, recs, { timeZone, chat });
        merged.text = withArchived(merged.text, archived);
        if (!merged.added && merged.text === was) continue;
        added += merged.added;
        if (Buffer.byteLength(merged.text, "utf8") <= limit) { await files.write(file, merged.text); continue; }
        const { head, days } = parseChat(merged.text);
        const [first, ...rest] = packDays([...days].sort((a, b) => a[0].localeCompare(b[0])), limit - Buffer.byteLength(head.join("\n")) - 256);
        await addParts(chat, path, title, rest);
        await files.write(file, renderChat(head, new Map(first)));
      }
      let { text, added: fresh } = mergeChat(existing, title, toMain, { timeZone, chat });
      text = withArchived(text, archived);
      const changed = fresh > 0 || existing !== before || text !== existing;
      if (changed && Buffer.byteLength(text, "utf8") > limit) {
        const { head, days } = parseChat(text);
        const sorted = [...days].sort((a, b) => a[0].localeCompare(b[0]));
        const room = limit - Buffer.byteLength(head.join("\n")) - 256;
        let cut = sorted.length - 1;
        let size = daySize(...sorted[cut]);
        while (cut > 0 && sorted[cut - 1][0].slice(0, 7) === sorted[cut][0].slice(0, 7) && size + daySize(...sorted[cut - 1]) <= room / 2) {
          cut -= 1;
          size += daySize(...sorted[cut]);
        }
        if (cut > 0) {
          partsOf(chat).until = sorted[cut][0];
          await addParts(chat, path, title, packDays(sorted.slice(0, cut), room));
          text = renderChat(head, new Map(sorted.slice(cut)));
        }
      }
      if (changed) await files.write(path, text);
      added += fresh;
      if (joining.length) {
        for (const [other, file] of joining) { map[other] = path; joined.push({ file, into: path }); }
        writeChats(dir, map);
      }
      saved.push(...list);
      chats.push({ file: path, added });
    } catch (err) {
      failed.push({ file: path ?? `${FOLDER}/${fileName(name) || "chat"}.md`, problem: err instanceof Error ? err.message : String(err) });
    }
  }

  const done = readJson(join(dir, TITLED));
  for (const [chat, path] of Object.entries(map)) {
    const name = cleanName(groupNames?.[chat]);
    if (!chat.endsWith("@g.us") || !name || done[chat] || !path.startsWith(`${FOLDER}/group ${jidUser(chat)}`)) continue;
    try {
      for (const file of [path, ...(Array.isArray(months[chat]?.parts) ? months[chat].parts.map(p => p.file) : [])]) {
        const text = await files.read(file);
        const named = withGroupName(text, chat, name);
        if (text !== null && named !== text) await files.write(file, named);
      }
      done[chat] = name;
      writeJson(join(dir, TITLED), done);
      titled.push({ file: path, name });
    } catch (err) {
      failed.push({ file: path, problem: err instanceof Error ? err.message : String(err) });
    }
  }
  return { saved, chats, failed, joined, titled };
}
