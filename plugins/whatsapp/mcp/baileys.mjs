import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const oneToken = e => String((e && e.message) || e || "none").replace(/\s+/g, "_").slice(0, 160);

const SILENT = { level: "silent", child: () => SILENT, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} };

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ENTRY = join(ROOT, "node_modules", "@whiskeysockets", "baileys", "lib", "index.js");

export function installPackages(root = ROOT) {
  return new Promise((resolve, reject) => {
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    execFile(npm, ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: root, timeout: 180_000, shell: process.platform === "win32" },
      (err, _out, stderr) => (err ? reject(new Error(String(stderr || err.message).trim().split("\n").slice(-3).join(" "))) : resolve()));
  });
}

let loaded = null;
export async function loadBaileys({ root = ROOT, entry = ENTRY, install = installPackages } = {}) {
  if (!loaded) {
    loaded = (async () => {
      if (!existsSync(entry)) {
        try { await install(root); }
        catch (err) {
          throw new Error(`Baileys, the WhatsApp library this plugin uses, isn't installed, and installing it failed: ${oneToken(err)}. `
            + `In a Terminal, run: cd '${root.replaceAll("'", "'\\''")}' && npm ci --omit=dev --ignore-scripts`);
        }
      }
      return await import(pathToFileURL(entry).href);
    })().catch(err => { loaded = null; throw err; });
  }
  return loaded;
}

export const HISTORY_TYPES = new Map([[0, "initial"], [3, "recent"]]);
const RECENT = 3;
const PUSH_NAME = 4;

export function contactsOf({ contacts = [], chats = [], lidPnMappings = [] } = {}) {
  const lids = {};
  const names = {};
  const groups = {};
  const archived = {};
  const text = v => (typeof v === "string" ? v.trim() : "");
  const bare = jid => { const [user, server] = text(jid).split("@"); return server ? `${user.split(":")[0]}@${server}` : ""; };
  const pair = (lid, pn) => { if (bare(lid).endsWith("@lid") && bare(pn).endsWith("@s.whatsapp.net")) lids[bare(lid)] = bare(pn); };
  for (const m of lidPnMappings ?? []) pair(m?.lid, m?.pn);
  for (const c of chats ?? []) if (bare(c?.id) && typeof c.archived === "boolean") archived[bare(c.id)] = c.archived;
  for (const c of [...(contacts ?? []), ...(chats ?? [])]) {
    const id = bare(c?.id);
    if (!id) continue;
    if (id.endsWith("@g.us")) {
      const subject = text(c.subject) || text(c.name);
      if (subject) groups[id] = subject;
      continue;
    }
    const lid = c.lid ?? c.lidJid ?? (id.endsWith("@lid") ? id : "");
    const pn = c.phoneNumber ?? c.pnJid ?? (id.endsWith("@s.whatsapp.net") ? id : "");
    pair(lid, pn);
    const name = text(c.name) || text(c.notify) || text(c.verifiedName);
    if (name) for (const jid of [id, bare(lid), bare(pn)]) if (jid) names[jid] = name;
  }
  return { lids, names, groups, archived };
}

export function linkedState(creds) {
  const id = creds?.me?.id;
  if (!id || !creds?.account) return { linked: false, number: "" };
  return { linked: true, number: String(id).split("@")[0].split(":")[0] };
}

export const halfLinked = creds => !!creds && !linkedState(creds).linked && !!(creds.me || creds.pairingCode);

export async function pullWhatsApp({
  authDir, log = () => {}, selfNumber = "", pair = false, onMessage = () => {}, onPairingCode = () => {}, onContacts = () => {}, afterDrain = null,
  history = false, waitHistory = false, historyQuietMs = 180000,
  baileys = null, connectTimeoutMs = 20000, linkTimeoutMs = 180000, drainTimeoutMs = 30000, quietMs = 3000, now = () => Date.now(),
}) {
  const b = baileys ?? await loadBaileys();
  const { state, saveCreds } = await b.useMultiFileAuthState(authDir);
  const { version } = await b.fetchLatestBaileysVersion();
  const startAt = now();
  let sock = null;
  let count = 0;
  let received = 0;
  let msToOpen = 0;
  let opened = false;
  let requestedPairing = false;
  let paired = false;
  let saving = Promise.resolve();
  let lastActivity = now();
  const tally = {};
  let lastChunk = null;
  let historyDone = false;

  return await new Promise(resolve => {
    let settled = false;
    let deadline = null;
    let draining = false;
    let quiet = null;
    const finish = reason => {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      if (quiet) clearInterval(quiet);
      try {
        sock?.ev?.removeAllListeners();
        sock?.ws?.removeAllListeners?.();
        sock?.end?.(new Error("pull-done"));
      } catch { }
      saving.finally(() => resolve({ count, received, history: tally, msToOpen, reason: reason ?? null, linked: linkedState(state.creds).linked }));
    };
    const arm = (ms, reason) => {
      if (deadline) clearTimeout(deadline);
      deadline = setTimeout(() => finish(reason), ms);
    };
    arm(connectTimeoutMs, "connect-timeout");

    try {
      sock = b.makeWASocket({
        version, auth: state, browser: b.Browsers.appropriate("Chrome"), logger: SILENT,
        markOnlineOnConnect: false, syncFullHistory: false,
        ...(history ? { shouldSyncHistoryMessage: ({ syncType }) => HISTORY_TYPES.has(syncType) || syncType === PUSH_NAME } : {}),
      });

      const learn = set => { try { onContacts(contactsOf(set)); } catch (err) { log("contacts-error", { err: oneToken(err) }); } };
      sock.ev.on("contacts.upsert", contacts => learn({ contacts }));
      sock.ev.on("contacts.update", contacts => learn({ contacts }));
      sock.ev.on("chats.upsert", chats => learn({ chats }));
      sock.ev.on("chats.update", chats => learn({ chats }));
      sock.ev.on("groups.upsert", groups => learn({ chats: groups }));
      sock.ev.on("groups.update", groups => learn({ chats: groups }));
      sock.ev.on("lid-mapping.update", pair => learn({ lidPnMappings: [pair] }));

      sock.ev.on("creds.update", () => {
        saving = saving.then(saveCreds).catch(err => log("creds-save-error", { err: oneToken(err) }));
      });

      sock.ws.on("CB:message", () => { lastActivity = now(); });

      sock.ws.on("CB:ib,,offline", node => {
        count = +(b.getBinaryNodeChild(node, "offline")?.attrs?.count || 0);
        log("pull-offline", { count });
      });

      sock.ev.on("connection.update", u => {
        const { connection, qr, receivedPendingNotifications, isNewLogin } = u;
        if (qr && !requestedPairing) {
          requestedPairing = true;
          if (!pair) { log("pull-not-linked", {}); return finish("not-linked"); }
          if (!selfNumber) { log("pairing-error", { reason: "no-number" }); return finish("not-linked"); }
          sock.requestPairingCode(selfNumber)
            .then(code => { log("pairing-code", { codeLen: code.length }); onPairingCode(code); })
            .catch(err => { log("pairing-error", { reason: "request-failed", error: oneToken(err) }); finish("closed"); });
          arm(linkTimeoutMs, "connect-timeout");
        }
        if (isNewLogin) paired = true;
        if (connection === "open" && !opened) {
          opened = true;
          msToOpen = now() - startAt;
          log("pull-connected", { msToOpen });
          arm(drainTimeoutMs, "drain-timeout");
        }
        if (connection === "close") {
          const code = u.lastDisconnect?.error?.output?.statusCode;
          log("pull-closed", { code: code ?? "none" });
          if (paired || (requestedPairing && linkedState(state.creds).linked)) return finish("linked");
          return finish(code === 401 ? "logged-out" : "closed");
        }
        if (receivedPendingNotifications && !draining) {
          draining = true;
          const drainAt = now();
          arm(waitHistory ? historyQuietMs + drainTimeoutMs : drainTimeoutMs, "drain-timeout");
          lastActivity = now();
          quiet = setInterval(() => {
            if (now() - lastActivity < quietMs) return;
            if (waitHistory && !historyDone && now() - (lastChunk ?? drainAt) < historyQuietMs) return;
            if (sock.ev.isBuffering?.()) return;
            clearInterval(quiet);
            quiet = null;
            log("pull-quiet", { quietMs, ...(waitHistory ? { historyDone } : {}) });
            Promise.resolve()
              .then(() => (afterDrain ? afterDrain(sock) : undefined))
              .catch(err => log("after-drain-error", { err: oneToken(err) }))
              .then(() => finish(null));
          }, Math.max(10, Math.min(250, quietMs / 4)));
        }
      });

      if (history) {
        sock.ev.on("messaging-history.set", ({ messages = [], chats = [], contacts = [], lidPnMappings = [], syncType, progress, chunkOrder }) => {
          lastActivity = now();
          learn({ contacts, chats, lidPnMappings });
          const kind = HISTORY_TYPES.get(syncType) ?? `merged-${syncType ?? "none"}`;
          lastChunk = now();
          const alias = new Map();
          for (const c of chats) {
            if (c?.id && c.pnJid) alias.set(c.id, c.pnJid);
            else if (c?.id && c.lidJid) alias.set(c.id, c.lidJid);
          }
          if (waitHistory && draining) arm(historyQuietMs + drainTimeoutMs, "drain-timeout");
          const t = (tally[kind] ??= { chats: 0, messages: 0 });
          t.chats += chats.length;
          t.messages += messages.length;
          log("history-chunk", { syncType: kind, chunkOrder: chunkOrder ?? "none", progress: progress ?? "none", chats: chats.length, messages: messages.length });
          for (const m of messages) {
            received += 1;
            try { onMessage(m, { history: syncType ?? -1, alt: alias.get(m?.key?.remoteJid) }); } catch (err) { log("message-error", { err: oneToken(err) }); }
          }
          if (syncType === RECENT && progress === 100) historyDone = true;
        });
        sock.ev.on("messaging-history.status", ({ syncType, status }) => {
          log("history-status", { syncType: HISTORY_TYPES.get(syncType) ?? syncType, status });
          if (syncType === RECENT) historyDone = true;
        });
      }

      sock.ev.on("messages.upsert", ({ messages, type }) => {
        if (type !== "notify" && type !== "append") return;
        lastActivity = now();
        for (const m of messages) {
          received += 1;
          try { onMessage(m); } catch (err) { log("message-error", { err: oneToken(err) }); }
        }
      });
    } catch (err) {
      log("wa-connect-error", { err: oneToken(err) });
      finish("connect-timeout");
    }
  });
}
