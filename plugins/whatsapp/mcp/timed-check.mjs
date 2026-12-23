import { whichSignIn } from "./fabrik.mjs";
import { chatsIn, createWhatsAppPull, readPending } from "./pull.mjs";
import { pullWhatsApp } from "./baileys.mjs";
import { archiveFor, countHistory, keysPath, lockDown, saveSettings, settingsOf, stateOf } from "./keys.mjs";
import { timerPaths, writeLog } from "./timer.mjs";

const plural = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;

function reasonOf(r) {
  if (r.reason === "not-linked" || r.reason === "logged-out") return "WhatsApp isn't linked on this computer. Link it again in a Claude session.";
  if (r.reason === "connect-timeout") return "WhatsApp didn't answer within 20 seconds. The computer may have been offline.";
  if (r.reason === "drain-timeout") return "WhatsApp kept sending for longer than 30 seconds. The next run takes the rest.";
  if (r.reason === "closed") return "WhatsApp closed the connection. The next run tries again.";
  if (r.report?.problem) return `The messages weren't saved in fabrik: ${r.report.problem}`;
  return null;
}

export function logLine(r) {
  const waiting = (r.waiting ? `; ${plural(r.waiting, "message")} from ${plural(r.chatsWaiting ?? 1, "chat")} wait for the next check` : "")
    + (r.skipped ? `; deleted ${plural(r.skipped, "message")} from ${plural(r.chatsSkipped ?? 1, "skipped chat")}, unsaved` : "")
    + (r.held ? `; ${plural(r.held, "message")} from ${plural(r.chatsHeld ?? 1, "chat")} not on the save list wait to be chosen` : "");
  if (r.reason === "busy") return `skipped: another check was connected to WhatsApp${waiting}`;
  const reason = reasonOf(r);
  if (reason) return `stopped: ${reason}${waiting}`;
  const changed = (r.report?.chats ?? []).filter(c => c.added);
  const added = changed.reduce((n, c) => n + c.added, 0);
  const failed = (r.report?.failed ?? []).map(f => `; ${f.file} wasn't saved: ${f.problem}`).join("");
  const saved = added ? `saved ${plural(added, "message")} from ${plural(changed.length, "chat")} in ${r.report.scope.code}` : "no new messages";
  return `${saved}${failed}${waiting}`;
}

export async function runTimedCheck({ folder, log = timerPaths().log, home, hooks, now = () => new Date() }) {
  hooks ??= process.env.WHATSAPP_TEST_HOOKS ? await import(process.env.WHATSAPP_TEST_HOOKS) : {};
  const write = line => writeLog(log, `${now().toISOString()} ${line}`);
  const signIn = whichSignIn(folder, home);
  if (signIn.problem) { write(`stopped: ${signIn.problem}`); return 1; }
  const person = { ...signIn, dir: keysPath(signIn.email, home) };
  if (!stateOf(person.dir).linked) {
    const waiting = readPending(person.dir);
    write(`stopped: ${reasonOf({ reason: "not-linked" })}${waiting.length ? `; ${plural(waiting.length, "message")} from ${plural(chatsIn(waiting), "chat")} wait to be saved` : ""}`);
    return 1;
  }
  const pull = createWhatsAppPull({ authDir: person.dir, archive: archiveFor(person, hooks), pullImpl: hooks.pullWhatsApp ?? pullWhatsApp });
  let r;
  try { r = await pull.run({ trigger: "timer", history: settingsOf(person.dir).history === true }); }
  catch (err) { write(`stopped: ${err instanceof Error ? err.message : String(err)}`); return 1; }
  countHistory(person.dir, r);
  lockDown(person.dir);
  if (!r.reason) saveSettings(person.dir, { ...settingsOf(person.dir), lastCheck: now().toISOString() });
  write(logLine(r));
  return r.reason === "busy" || !reasonOf(r) ? 0 : 1;
}
