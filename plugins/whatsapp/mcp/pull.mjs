import { appendFileSync, closeSync, openSync, readFileSync, writeFileSync, renameSync, chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { formatInbound, chatKind, jidUser, cleanName, isLid, isPhone } from "./handler.mjs";
import { pullWhatsApp as defaultPull } from "./baileys.mjs";
import { namesToGive, readChats } from "./archive.mjs";
import { namesOf, readChoice, sortByChoice } from "./choice.mjs";

export const PENDING = "pending.jsonl";
export const LOCK = "check.lock";
export const GROUPS = "groups.json";
export const CHATS_PER_CHECK = 20;
export const LIDS = "lids.json";
export const NAMES = "names.json";
export const ARCHIVED_CHATS = "archived.json";

const phoneJid = jid => `${jidUser(jid)}@s.whatsapp.net`;
const readMap = (dir, name) => { try { const map = JSON.parse(readFileSync(join(dir, name), "utf8")); return map && typeof map === "object" ? map : {}; } catch { return {}; } };
function addToMap(dir, name, pairs, under = {}) {
  if (!Object.keys(pairs).length && !Object.keys(under).length) return;
  const file = join(dir, name);
  const temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify({ ...under, ...readMap(dir, name), ...pairs }, null, 1), { mode: 0o600 });
  renameSync(temp, file);
}
const readLids = dir => readMap(dir, LIDS);
const saveLids = (dir, pairs) => addToMap(dir, LIDS, pairs);

export function selfPair(dir) {
  const me = readMap(dir, "creds.json").me;
  return isLid(`${me?.lid ?? ""}`.replace(/:\d+@/, "@")) && isPhone(`${me?.id ?? ""}`.replace(/:\d+@/, "@"))
    ? { [`${jidUser(me.lid)}@lid`]: phoneJid(me.id) } : {};
}

export function withSender(r, lids, names) {
  if (r.fromMe) return r;
  const old = !r.sender && /^\+(\d+)$/.exec(r.from ?? "");
  const sender = r.sender || (old && (lids[`${old[1]}@lid`] || names[`${old[1]}@lid`]) ? `${old[1]}@lid` : "");
  if (r.from && !old) return r;
  if (r.from && old && !sender) return r;
  const ids = [sender, r.senderAlt].filter(Boolean);
  const all = [...ids, ...ids.filter(isLid).map(l => lids[l]).filter(Boolean)];
  const name = all.map(j => cleanName(names[j])).find(Boolean);
  const phone = all.find(isPhone);
  return { ...r, sender, from: name || (phone ? `+${jidUser(phone)}` : "") };
}

function pairOf(r) {
  const lid = [r.chat, r.alt].find(j => j?.endsWith("@lid"));
  const pn = [r.chat, r.alt].find(j => j?.endsWith("@s.whatsapp.net"));
  return lid && pn ? { [lid]: phoneJid(pn) } : null;
}

export function withAlias(r, lids) {
  if (r.kind !== "direct" || r.alt) return r;
  const pn = lids[r.chat];
  const lid = pn ? null : Object.keys(lids).find(l => lids[l] === r.chat);
  const alt = pn ?? lid;
  if (!alt) return r;
  return { ...r, alt, number: r.number || jidUser(pn ?? r.chat) };
}

export function isArchived(r, states, lids = {}) {
  let newest = null;
  for (const jid of namesOf(r.chat, r.alt, lids)) {
    const s = states[jid];
    if (typeof s?.archived === "boolean" && (!newest || (s.at ?? 0) >= (newest.at ?? 0))) newest = s;
  }
  return newest?.archived === true;
}

export const chatsIn = list => new Set(list.map(m => m.chat)).size;

export function nextBatch(list, limit = CHATS_PER_CHECK) {
  const oldest = new Map();
  for (const m of list) if (!oldest.has(m.chat) || m.at < oldest.get(m.chat)) oldest.set(m.chat, m.at);
  const chosen = new Set([...oldest].sort((a, b) => a[1] - b[1]).slice(0, limit).map(([chat]) => chat));
  return list.filter(m => chosen.has(m.chat));
}

const readGroups = dir => readMap(dir, GROUPS);
const saveGroups = (dir, names) => addToMap(dir, GROUPS, names);

export function readPending(authDir) {
  let text = "";
  try { text = readFileSync(join(authDir, PENDING), "utf8"); } catch { return []; }
  const seen = new Map();
  const list = [];
  for (const line of text.split("\n")) {
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (!m?.chat || !m?.id) continue;
    const key = `${m.chat} ${m.id}`;
    if (seen.has(key)) {
      const i = seen.get(key);
      const w = list[i];
      const same = w.at === m.at && w.text === m.text && JSON.stringify(w.media ?? null) === JSON.stringify(m.media ?? null);
      if (same && !w.fromMe && !m.fromMe && !w.from && !w.sender && (m.from || m.sender)) {
        list[i] = { ...w, from: m.from ?? "", sender: m.sender ?? "", senderAlt: m.senderAlt ?? "" };
      }
      continue;
    }
    seen.set(key, list.length);
    list.push(m);
  }
  return list;
}

export function addPending(authDir, record) {
  const file = join(authDir, PENDING);
  appendFileSync(file, JSON.stringify(record) + "\n", { mode: 0o600 });
}

export function writePending(authDir, list) {
  const file = join(authDir, PENDING);
  const temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, list.map(m => JSON.stringify(m) + "\n").join(""), { mode: 0o600 });
  renameSync(temp, file);
  chmodSync(file, 0o600);
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (err) { return err?.code === "EPERM"; } };

export function takeLock(authDir) {
  const file = join(authDir, LOCK);
  for (let tries = 0; tries < 2; tries += 1) {
    try {
      const fd = openSync(file, "wx", 0o600);
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(file, { force: true });
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      const holder = Number(readFileSync(file, "utf8").trim());
      if (Number.isInteger(holder) && holder > 0 && alive(holder)) return null;
      rmSync(file, { force: true });
    }
  }
  return null;
}

async function within(promise, ms) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, no) => { timer = setTimeout(() => no(new Error("timeout")), ms); })]); }
  finally { clearTimeout(timer); }
}

async function groupNames(sock, jids, ms = 5000) {
  const names = {};
  if (typeof sock?.groupFetchAllParticipating === "function") {
    try {
      const all = await within(sock.groupFetchAllParticipating(), 10_000);
      for (const [jid, meta] of Object.entries(all ?? {})) if (typeof meta?.subject === "string" && meta.subject.trim()) names[jid] = meta.subject.trim();
      return names;
    } catch { }
  }
  if (typeof sock?.groupMetadata !== "function") return names;
  for (const jid of jids) {
    try {
      const meta = await within(sock.groupMetadata(jid), ms);
      if (typeof meta?.subject === "string" && meta.subject.trim()) names[jid] = meta.subject.trim();
    } catch { }
  }
  return names;
}

export function createWhatsAppPull({ authDir, archive, log = () => {}, pullImpl = defaultPull, now = () => Date.now(), genId = () => randomUUID().slice(0, 8) }) {
  let inflight = null;

  async function once({ trigger = "check", pair = false, selfNumber = "", onPairingCode, afterDrain, history = false, onHistory = () => {} } = {}) {
    const pullId = genId();
    const plog = (op, fields = {}) => log(op, { pullId, ...fields });
    const startAt = now();
    plog("pull-start", { trigger });
    const release = takeLock(authDir);
    if (!release) {
      plog("pull-busy", {});
      const waiting = readPending(authDir);
      return { pullId, count: 0, taken: 0, ignored: 0, saved: 0, waiting: waiting.length, chatsWaiting: chatsIn(waiting), reason: "busy", linked: undefined, report: null };
    }
    try { return await locked(); } finally { release(); }

    async function locked() {
      const taken = [];
      let ignored = 0;
      const fromHistory = { chats: new Set(), messages: 0 };
      const learnt = { lids: {}, names: {}, pushNames: {}, groups: {}, archived: {} };
      const onContacts = ({ lids = {}, names = {}, groups = {}, archived = {} } = {}) => {
        Object.assign(learnt.lids, lids);
        Object.assign(learnt.names, names);
        Object.assign(learnt.groups, groups);
        const at = now();
        for (const [jid, state] of Object.entries(archived)) if (typeof state === "boolean") learnt.archived[jid] = { archived: state, at };
      };
      const keepLearnt = () => {
        saveLids(authDir, learnt.lids);
        addToMap(authDir, NAMES, learnt.names, learnt.pushNames);
        saveGroups(authDir, learnt.groups);
        addToMap(authDir, ARCHIVED_CHATS, learnt.archived);
      };
      const onMessage = (waMessage, meta) => {
        let record = formatInbound(waMessage);
        if (!record) { ignored += 1; return; }
        const push = cleanName(waMessage.pushName);
        if (push && !record.fromMe) for (const jid of [record.sender, record.senderAlt]) if (jid) learnt.pushNames[jid] = push;
        if (meta?.alt && !record.alt && record.kind === "direct" && meta.alt !== record.chat) {
          record = { ...record, alt: meta.alt, number: record.number || (meta.alt.endsWith("@s.whatsapp.net") ? jidUser(meta.alt) : "") };
        }
        taken.push(record);
        addPending(authDir, record);
        if (meta?.history !== undefined) {
          fromHistory.chats.add(record.chat);
          fromHistory.messages += 1;
          onHistory({ chats: fromHistory.chats.size, messages: fromHistory.messages });
        }
      };
      const names = {};
      const drained = async sock => {
        keepLearnt();
        const all = [...taken, ...readPending(authDir)];
        const groups = [...new Set([...all.map(r => r.chat), ...Object.keys(readChats(authDir))].filter(c => chatKind(c) === "group"))];
        const known = readGroups(authDir);
        const unnamed = groups.filter(g => !known[g]);
        if (unnamed.length) Object.assign(names, await groupNames(sock, unnamed));
        saveGroups(authDir, names);
        const paired = readLids(authDir);
        const lids = [...new Set(all.flatMap(r => [r.alt ? "" : r.chat, r.sender, r.senderAlt]).filter(j => isLid(j) && !paired[j]))];
        const lookup = sock?.signalRepository?.lidMapping;
        const found = {};
        for (const lid of typeof lookup?.getPNForLID === "function" ? lids : []) {
          try {
            const pn = await within(lookup.getPNForLID(lid), 2000);
            if (typeof pn === "string" && pn.includes("@")) found[lid] = phoneJid(pn);
          } catch { }
        }
        saveLids(authDir, found);
        if (afterDrain) await afterDrain(sock);
      };
      const r = await pullImpl({ authDir, log: plog, selfNumber, pair, onMessage, onContacts, onPairingCode, afterDrain: drained, history, now });

      let historyReason;
      if (pair && r.reason === "linked" && history) {
        plog("history-wait", {});
        const h = await pullImpl({ authDir, log: plog, onMessage, onContacts, afterDrain: drained, history, waitHistory: true, now });
        historyReason = h.reason;
        r.count = h.count;
        plog("history-done", { reason: h.reason ?? "none", chats: fromHistory.chats.size, messages: fromHistory.messages, ...Object.fromEntries(Object.entries(h.history ?? {}).map(([k, v]) => [k, `${v.chats}/${v.messages}`])) });
      }

      keepLearnt();
      saveLids(authDir, Object.assign(selfPair(authDir), ...readPending(authDir).map(pairOf).filter(Boolean)));
      const lids = readLids(authDir);
      const people = readMap(authDir, NAMES);
      const waiting = readPending(authDir).map(r => withSender(withAlias(r, lids), lids, people));

      const choice = readChoice(authDir);
      const sorted = sortByChoice(waiting, choice, lids);
      const skipped = new Set(sorted.skip);
      const kept = waiting.filter(m => !skipped.has(m));
      if (skipped.size) writePending(authDir, kept);

      let report = null;
      let saved = 0;
      const groupNamesKnown = { ...readGroups(authDir), ...names };
      if ((sorted.save.length || namesToGive(authDir, groupNamesKnown)) && archive && trigger !== "link") {
        try {
          const states = readMap(authDir, ARCHIVED_CHATS);
          report = await archive(nextBatch(sorted.save).map(m => ({ ...m, archived: isArchived(m, states, lids) })), groupNamesKnown);
          const done = new Set((report?.saved ?? []).map(m => `${m.chat} ${m.id}`));
          const left = kept.filter(m => !done.has(`${m.chat} ${m.id}`));
          saved = kept.length - left.length;
          writePending(authDir, left);
        } catch (err) {
          report = { problem: err instanceof Error ? err.message : String(err) };
        }
      }
      const rest = sortByChoice(readPending(authDir).map(m => withAlias(m, lids)), choice, lids);
      const left = rest.save.length;
      const ranMs = now() - startAt;
      plog(r.reason && r.reason !== "linked" ? "pull-fail" : "pull-done", { reason: r.reason ?? "none", ranMs, count: r.count, taken: taken.length, saved, waiting: left, held: rest.wait.length, skipped: skipped.size });
      return {
        pullId, count: r.count, taken: taken.length, ignored, saved, waiting: left, chatsWaiting: chatsIn(rest.save),
        held: rest.wait.length, chatsHeld: chatsIn(rest.wait), skipped: skipped.size, chatsSkipped: chatsIn(sorted.skip),
        history: { chats: fromHistory.chats.size, messages: fromHistory.messages }, historyReason, reason: r.reason, linked: r.linked, report,
      };
    }
  }

  let inflightTrigger = null;
  function run(options = {}) {
    const trigger = options.trigger ?? "check";
    if (inflight && trigger === inflightTrigger) return inflight;
    if (inflight) {
      const waiting = readPending(authDir);
      return Promise.resolve({ count: 0, taken: 0, ignored: 0, saved: 0, waiting: waiting.length, chatsWaiting: chatsIn(waiting), reason: "busy", report: null });
    }
    inflightTrigger = trigger;
    inflight = once(options).finally(() => { inflight = null; inflightTrigger = null; });
    return inflight;
  }

  return { run, running: () => inflight };
}
