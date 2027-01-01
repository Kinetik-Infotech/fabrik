import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { aboutOf, update as updateWith, updatedWords } from "../cli/update.mjs";
import { writeActorFile } from "../cli/lib/actor-file.mjs";
import { functionHash, PROJECT_FILE, SETUP_FOLDER } from "../cli/owner-setup.mjs";
import { startManagementApi } from "./stand-in-management-api.mjs";
import { COMPUTE_STOP } from "../cli/management.mjs";

const REF = "abcdefghijklmnopqrst";
const TOKEN = "sbp_madeup0000token1111for2222tests";
const NEWEST = { installed: "1.0.0", newest: "1.0.0", behind: false };
const update = (argv, folder, call, options = {}) => updateWith(argv, folder, call, { plugin: async () => NEWEST, ...options });
const noToken = async () => { throw new Error("asked for a token"); };

const build = await import(pathToFileURL(join(SETUP_FOLDER, "build.mjs")).href);
const FUNCTIONS = build.functions(SETUP_FOLDER);

function project(t, stale = []) {
  const folder = mkdtempSync(join(tmpdir(), "fabrik-update-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const functions = Object.fromEntries(FUNCTIONS.map(f => [f.name, stale.includes(f.name) ? "0".repeat(64) : functionHash(f)]));
  writeFileSync(join(folder, PROJECT_FILE), JSON.stringify({ ref: REF, name: "fabrik", functions }));
  return folder;
}

const SERIAL = JSON.parse(readFileSync(join(SETUP_FOLDER, "content", "content.json"), "utf8")).serial;

function upgrader(ledgers, { old = false, refuse = null, content = SERIAL } = {}) {
  const sent = [];
  const state = { content };
  const call = async body => {
    sent.push(body);
    if (body.list) return old ? { ok: false, problem: "Give the upgrade's four-digit number and its name, as its file is named." } : { ok: true, ledgers: structuredClone(ledgers), content: state.content };
    if (body.content) {
      const serial = JSON.parse(body.text).serial;
      if (serial <= state.content) return { ok: false, problem: `Content bundle ${serial} is not newer than this project's, ${state.content}, so it was not saved.` };
      state.content = serial;
      return { ok: true, content: serial };
    }
    const id = `${body.number}-${body.name}`;
    if (ledgers[body.series].includes(id)) return { ok: false, problem: `Upgrade ${body.number} is already applied here, so it was not applied again.` };
    if (refuse === id) return { ok: false, problem: `Upgrade ${id} failed, and nothing of it was kept: boom` };
    ledgers[body.series].push(id);
    return { ok: true, upgrade: id, ledger: ledgers[body.series] };
  };
  return { call, sent, ledgers, state };
}
const fabrikUpTo = n => ["0001-baseline", "0002-set-based-lookups", "0003-second-factor", "0004-graph-reader", "0005-private-sessions",
  "0006-record-source", "0007-ported-tools", "0008-mailbox", "0009-save-version-check", "0010-mail-send", "0011-mail-signature", "0012-public-agent", "0013-public-agent-sitekey", "0014-public-agents", "0015-public-exchanges", "0016-waiting-for-classes", "0017-glossary-tags", "0018-unextracted-terms", "0019-shared-logins", "0020-own-records-set", "0021-public-agent-topic", "0022-public-agent-greeting", "0023-public-agent-pass", "0024-add-person", "0025-vault-keys", "0026-vault-only", "0027-vault-restore-cancel", "0028-vault-recovery-holders", "0029-served-content", "0030-embed-on-the-device", "0031-job-queue", "0032-sources", "0033-sources-fixes", "0034-matches-and-renames", "0035-keep-current", "0036-intake", "0037-new-key-needs-fields", "0038-fetched-rows-win", "0039-triage-by-job-holder", "0040-file-items-added-lines", "0041-chat-first-read-save-history", "0042-text-on-the-device", "0043-extract-jobs", "0044-bounded-job-sweep", "0045-connector-refresh", "0046-pulls-connector-only", "0047-pulls-by-account", "0048-work-status", "0049-read-grants-plan", "0050-grant-lookup", "0051-slack", "0052-claim-counts-by-file", "0053-archived-chats-not-triaged", "0054-slack-approvals", "0055-record-embeddings", "0056-remove-slack-approvals", "0057-calendar", "0058-dismiss-failed-jobs", "0059-connections-on-the-device", "0060-slack-channel-scopes", "0061-brand", "0062-agent-look", "0063-database-summary", "0064-jobs-back-to-computers", "0065-authored-by", "0066-retire-relations", "0067-tasks-link-projects", "0068-contact-export-pages", "0069-find-then-check", "0070-poker", "0071-poker-betting", "0072-poker-betting-kept-first", "0073-poker-claude-turn", "0074-constitution", "0075-constitution-register", "0076-summary-records-by-index", "0077-objectives", "0078-objective-task-origin", "0079-send-later", "0080-social-posts", "0081-constitution-principles", "0082-agent-quick-questions", "0083-record-names-in-order", "0084-retry-failed-hosted-jobs", "0085-alerts", "0086-coming-events", "0087-calendar-fixes", "0088-stale-save-code", "0089-project-health", "0090-repeat-only", "0091-calendar-approval", "0092-booking-page", "0093-booking-confirmations", "0094-booking-several"].slice(0, n);
const SEARCH = ["0001-baseline", "0002-sentence-claim", "0003-graph-reader", "0004-claim-once", "0005-worker-budget", "0006-claim-source", "0007-any-word", "0008-retired-chunks", "0009-add-extraction", "0010-add-keeps-saves", "0011-embed-on-the-device", "0012-records-wait-for-no-one", "0013-chunks-by-structure", "0014-chat-days", "0015-chunks-follow-worker", "0016-skip-copies", "0017-intake", "0018-text-on-the-device", "0019-sweep-indexes", "0020-work-tally", "0021-claims-by-index", "0022-search-by-index", "0023-search-as-owner", "0024-waiting-entities-by-entity", "0025-writes-in-batches", "0026-connections-on-the-device", "0027-graph-tally", "0028-drop-replaced", "0029-current-content-first", "0030-restore-during-a-read", "0031-save-names-in-order", "0032-take-emptied-copies"];

test("update --check names the upgrades the project lacks, with what each brings, and the functions that changed, fabrik-upgrade first", async t => {
  const { call } = upgrader({ fabrik: fabrikUpTo(8), file_search: SEARCH });
  const out = await update(["--check"], project(t, ["fabrik-apps", "fabrik-upgrade"]), call);
  assert.equal(out.ok, true);
  assert.equal(out.behind, true);
  assert.deepEqual(out.upgrades.map(u => u.id), ["0009-save-version-check", "0010-mail-send", "0011-mail-signature", "0012-public-agent", "0013-public-agent-sitekey", "0014-public-agents", "0015-public-exchanges", "0016-waiting-for-classes", "0017-glossary-tags", "0018-unextracted-terms", "0019-shared-logins", "0020-own-records-set", "0021-public-agent-topic", "0022-public-agent-greeting", "0023-public-agent-pass", "0024-add-person", "0025-vault-keys", "0026-vault-only", "0027-vault-restore-cancel", "0028-vault-recovery-holders", "0029-served-content", "0030-embed-on-the-device", "0031-job-queue", "0032-sources", "0033-sources-fixes", "0034-matches-and-renames", "0035-keep-current", "0036-intake", "0037-new-key-needs-fields", "0038-fetched-rows-win", "0039-triage-by-job-holder", "0040-file-items-added-lines", "0041-chat-first-read-save-history", "0042-text-on-the-device", "0043-extract-jobs", "0044-bounded-job-sweep", "0045-connector-refresh", "0046-pulls-connector-only", "0047-pulls-by-account", "0048-work-status", "0049-read-grants-plan", "0050-grant-lookup", "0051-slack", "0052-claim-counts-by-file", "0053-archived-chats-not-triaged", "0054-slack-approvals", "0055-record-embeddings", "0056-remove-slack-approvals", "0057-calendar", "0058-dismiss-failed-jobs", "0059-connections-on-the-device", "0060-slack-channel-scopes", "0061-brand", "0062-agent-look", "0063-database-summary", "0064-jobs-back-to-computers", "0065-authored-by", "0066-retire-relations", "0067-tasks-link-projects", "0068-contact-export-pages", "0069-find-then-check", "0070-poker", "0071-poker-betting", "0072-poker-betting-kept-first", "0073-poker-claude-turn", "0074-constitution", "0075-constitution-register", "0076-summary-records-by-index", "0077-objectives", "0078-objective-task-origin", "0079-send-later", "0080-social-posts", "0081-constitution-principles", "0082-agent-quick-questions", "0083-record-names-in-order", "0084-retry-failed-hosted-jobs", "0085-alerts", "0086-coming-events", "0087-calendar-fixes", "0088-stale-save-code", "0089-project-health", "0090-repeat-only", "0091-calendar-approval", "0092-booking-page", "0093-booking-confirmations", "0094-booking-several"]);
  assert.match(out.upgrades[1].about, /^Mail send$/);
  assert.match(out.upgrades[2].about, /^Mail signature$/);
  assert.deepEqual(out.functions, ["fabrik-upgrade", "fabrik-apps"]);
  assert.deepEqual(out.unsigned, []);
});

test("update --check on an up-to-date project answers behind false, and never lists fabrik-setup", async t => {
  const { call } = upgrader({ fabrik: fabrikUpTo(), file_search: SEARCH });
  const out = await update(["--check"], project(t, ["fabrik-setup"]), call);
  assert.equal(out.behind, false);
  assert.deepEqual(out.upgrades, []);
  assert.deepEqual(out.functions, []);
});

test("update --apply with only upgrades missing asks for no token, applies them in order, and passes over what an old fabrik-upgrade says is applied", async t => {
  const fresh = upgrader({ fabrik: fabrikUpTo(8), file_search: SEARCH });
  const out = await update(["--apply"], project(t), fresh.call, { askHidden: noToken });
  assert.deepEqual(out.applied, ["0009-save-version-check", "0010-mail-send", "0011-mail-signature", "0012-public-agent", "0013-public-agent-sitekey", "0014-public-agents", "0015-public-exchanges", "0016-waiting-for-classes", "0017-glossary-tags", "0018-unextracted-terms", "0019-shared-logins", "0020-own-records-set", "0021-public-agent-topic", "0022-public-agent-greeting", "0023-public-agent-pass", "0024-add-person", "0025-vault-keys", "0026-vault-only", "0027-vault-restore-cancel", "0028-vault-recovery-holders", "0029-served-content", "0030-embed-on-the-device", "0031-job-queue", "0032-sources", "0033-sources-fixes", "0034-matches-and-renames", "0035-keep-current", "0036-intake", "0037-new-key-needs-fields", "0038-fetched-rows-win", "0039-triage-by-job-holder", "0040-file-items-added-lines", "0041-chat-first-read-save-history", "0042-text-on-the-device", "0043-extract-jobs", "0044-bounded-job-sweep", "0045-connector-refresh", "0046-pulls-connector-only", "0047-pulls-by-account", "0048-work-status", "0049-read-grants-plan", "0050-grant-lookup", "0051-slack", "0052-claim-counts-by-file", "0053-archived-chats-not-triaged", "0054-slack-approvals", "0055-record-embeddings", "0056-remove-slack-approvals", "0057-calendar", "0058-dismiss-failed-jobs", "0059-connections-on-the-device", "0060-slack-channel-scopes", "0061-brand", "0062-agent-look", "0063-database-summary", "0064-jobs-back-to-computers", "0065-authored-by", "0066-retire-relations", "0067-tasks-link-projects", "0068-contact-export-pages", "0069-find-then-check", "0070-poker", "0071-poker-betting", "0072-poker-betting-kept-first", "0073-poker-claude-turn", "0074-constitution", "0075-constitution-register", "0076-summary-records-by-index", "0077-objectives", "0078-objective-task-origin", "0079-send-later", "0080-social-posts", "0081-constitution-principles", "0082-agent-quick-questions", "0083-record-names-in-order", "0084-retry-failed-hosted-jobs", "0085-alerts", "0086-coming-events", "0087-calendar-fixes", "0088-stale-save-code", "0089-project-health", "0090-repeat-only", "0091-calendar-approval", "0092-booking-page", "0093-booking-confirmations", "0094-booking-several"]);
  assert.deepEqual(out.deployed, []);
  assert.deepEqual(out.ledgers.fabrik, fabrikUpTo());
  const old = upgrader({ fabrik: fabrikUpTo(8), file_search: SEARCH }, { old: true });
  const fromOld = await update(["--apply"], project(t), old.call, { askHidden: noToken });
  assert.deepEqual(fromOld.applied, ["0009-save-version-check", "0010-mail-send", "0011-mail-signature", "0012-public-agent", "0013-public-agent-sitekey", "0014-public-agents", "0015-public-exchanges", "0016-waiting-for-classes", "0017-glossary-tags", "0018-unextracted-terms", "0019-shared-logins", "0020-own-records-set", "0021-public-agent-topic", "0022-public-agent-greeting", "0023-public-agent-pass", "0024-add-person", "0025-vault-keys", "0026-vault-only", "0027-vault-restore-cancel", "0028-vault-recovery-holders", "0029-served-content", "0030-embed-on-the-device", "0031-job-queue", "0032-sources", "0033-sources-fixes", "0034-matches-and-renames", "0035-keep-current", "0036-intake", "0037-new-key-needs-fields", "0038-fetched-rows-win", "0039-triage-by-job-holder", "0040-file-items-added-lines", "0041-chat-first-read-save-history", "0042-text-on-the-device", "0043-extract-jobs", "0044-bounded-job-sweep", "0045-connector-refresh", "0046-pulls-connector-only", "0047-pulls-by-account", "0048-work-status", "0049-read-grants-plan", "0050-grant-lookup", "0051-slack", "0052-claim-counts-by-file", "0053-archived-chats-not-triaged", "0054-slack-approvals", "0055-record-embeddings", "0056-remove-slack-approvals", "0057-calendar", "0058-dismiss-failed-jobs", "0059-connections-on-the-device", "0060-slack-channel-scopes", "0061-brand", "0062-agent-look", "0063-database-summary", "0064-jobs-back-to-computers", "0065-authored-by", "0066-retire-relations", "0067-tasks-link-projects", "0068-contact-export-pages", "0069-find-then-check", "0070-poker", "0071-poker-betting", "0072-poker-betting-kept-first", "0073-poker-claude-turn", "0074-constitution", "0075-constitution-register", "0076-summary-records-by-index", "0077-objectives", "0078-objective-task-origin", "0079-send-later", "0080-social-posts", "0081-constitution-principles", "0082-agent-quick-questions", "0083-record-names-in-order", "0084-retry-failed-hosted-jobs", "0085-alerts", "0086-coming-events", "0087-calendar-fixes", "0088-stale-save-code", "0089-project-health", "0090-repeat-only", "0091-calendar-approval", "0092-booking-page", "0093-booking-confirmations", "0094-booking-several"]);
  assert.ok(old.sent.filter(b => !b.list).every(b => typeof b.signature === "string" && b.signature.length > 40));
});

test("a fabrik-upgrade that fails to list its ledgers stops check and apply, and no upgrade is sent", async t => {
  const sent = [];
  const call = async body => { sent.push(body); return { ok: false, problem: "fabrik-upgrade answered 500: relation \"file_search.schema_upgrade\" does not exist" }; };
  for (const flag of ["--check", "--apply"]) {
    const out = await update([flag], project(t), call, { askHidden: noToken });
    assert.equal(out.ok, false);
    assert.match(out.problem, /fabrik-upgrade didn't list the project's upgrades: .*does not exist/);
  }
  assert.ok(sent.every(b => b.list === true), JSON.stringify(sent));
});

test("update --apply stops at the first refusal, and says which upgrade and why", async t => {
  const { call, ledgers } = upgrader({ fabrik: fabrikUpTo(8), file_search: SEARCH }, { refuse: "0009-save-version-check" });
  const out = await update(["--apply"], project(t), call, { askHidden: noToken });
  assert.equal(out.ok, false);
  assert.match(out.problem, /^Upgrade 0009-save-version-check was not applied: .*boom/);
  assert.deepEqual(ledgers.fabrik, fabrikUpTo(8));
});

test("update --apply deploys fabrik-upgrade from this computer's files before the upgrades and the other functions after, records each, and the next check is up to date", async t => {
  const api = await startManagementApi({ ref: REF, token: TOKEN });
  t.after(() => api.stop());
  const setup = signedSetup(t);
  const folder = projectOf(t, setup, ["fabrik-apps", "fabrik-upgrade"]);
  const up = upgrader({ fabrik: fabrikUpTo(8), file_search: SEARCH });
  const seen = [];
  const call = async body => { if (!body.list) seen.push(api.state.functions.map(f => f.slug).sort().join(",")); return up.call(body); };
  const lines = [];
  const out = await update(["--apply"], folder, call, { setup, askHidden: async () => TOKEN, say: l => lines.push(l), base: api.url, cli: noCli, keys: noKeychain() });
  assert.equal(out.ok, true, out.problem);
  assert.deepEqual(out.deployed, ["fabrik-upgrade", "fabrik-apps"]);
  assert.deepEqual(out.applied, ["0009-save-version-check", "0010-mail-send", "0011-mail-signature", "0012-public-agent", "0013-public-agent-sitekey", "0014-public-agents", "0015-public-exchanges", "0016-waiting-for-classes", "0017-glossary-tags", "0018-unextracted-terms", "0019-shared-logins", "0020-own-records-set", "0021-public-agent-topic", "0022-public-agent-greeting", "0023-public-agent-pass", "0024-add-person", "0025-vault-keys", "0026-vault-only", "0027-vault-restore-cancel", "0028-vault-recovery-holders", "0029-served-content", "0030-embed-on-the-device", "0031-job-queue", "0032-sources", "0033-sources-fixes", "0034-matches-and-renames", "0035-keep-current", "0036-intake", "0037-new-key-needs-fields", "0038-fetched-rows-win", "0039-triage-by-job-holder", "0040-file-items-added-lines", "0041-chat-first-read-save-history", "0042-text-on-the-device", "0043-extract-jobs", "0044-bounded-job-sweep", "0045-connector-refresh", "0046-pulls-connector-only", "0047-pulls-by-account", "0048-work-status", "0049-read-grants-plan", "0050-grant-lookup", "0051-slack", "0052-claim-counts-by-file", "0053-archived-chats-not-triaged", "0054-slack-approvals", "0055-record-embeddings", "0056-remove-slack-approvals", "0057-calendar", "0058-dismiss-failed-jobs", "0059-connections-on-the-device", "0060-slack-channel-scopes", "0061-brand", "0062-agent-look", "0063-database-summary", "0064-jobs-back-to-computers", "0065-authored-by", "0066-retire-relations", "0067-tasks-link-projects", "0068-contact-export-pages", "0069-find-then-check", "0070-poker", "0071-poker-betting", "0072-poker-betting-kept-first", "0073-poker-claude-turn", "0074-constitution", "0075-constitution-register", "0076-summary-records-by-index", "0077-objectives", "0078-objective-task-origin", "0079-send-later", "0080-social-posts", "0081-constitution-principles", "0082-agent-quick-questions", "0083-record-names-in-order", "0084-retry-failed-hosted-jobs", "0085-alerts", "0086-coming-events", "0087-calendar-fixes", "0088-stale-save-code", "0089-project-health", "0090-repeat-only", "0091-calendar-approval", "0092-booking-page", "0093-booking-confirmations", "0094-booking-several"]);
  assert.deepEqual(seen, Array(out.applied.length).fill("fabrik-upgrade"));
  const apps = api.state.functions.find(f => f.slug === "fabrik-apps");
  const made = build.functions(setup).find(f => f.name === "fabrik-apps");
  assert.equal(apps.verify_jwt, made.verify_jwt);
  assert.deepEqual(apps.files.map(f => f.name), made.files.map(f => f.name));
  assert.ok(apps.files.every((f, i) => f.text === readFileSync(made.files[i].path, "utf8")), "a deployed file differs from the one on disk");
  assert.ok(lines.some(l => l.startsWith("Delete the access token")), lines.join("\n"));
  assert.equal((await update(["--check"], folder, up.call, { setup })).behind, false);
});

test("update --apply with a token Supabase refuses says so, and records nothing", async t => {
  const api = await startManagementApi({ ref: REF, token: TOKEN });
  t.after(() => api.stop());
  const setup = signedSetup(t);
  const folder = projectOf(t, setup, ["fabrik-apps"]);
  const before = readFileSync(join(folder, PROJECT_FILE), "utf8");
  const { call } = upgrader({ fabrik: fabrikUpTo(19), file_search: SEARCH });
  const keys = keychain();
  const out = await update(["--apply"], folder, call, { setup, askHidden: async () => "sbp_wrong0000000000000000", base: api.url, cli: noCli, keys });
  assert.equal(out.ok, false);
  assert.match(out.problem, /^Supabase refused the token/);
  assert.equal(readFileSync(join(folder, PROJECT_FILE), "utf8"), before);
  assert.deepEqual(keys.box.kept, [], "a token Supabase refused is not kept");
});

test("update --apply deploys through the Supabase CLI when its login lists the project: no token is asked or kept, and the CLI's list is checked", async t => {
  const setup = signedSetup(t);
  const folder = projectOf(t, setup, ["fabrik-apps", "fabrik-upgrade"]);
  const deployedByCli = [];
  const cli = { has: async ref => ref === REF, deploy: async (ref, f) => { deployedByCli.push(`${ref}:${f.name}`); }, list: async () => build.functions(setup).map(f => ({ slug: f.name, verify_jwt: f.verify_jwt })) };
  const keys = keychain();
  const lines = [];
  const out = await update(["--apply"], folder, upgrader({ fabrik: fabrikUpTo(), file_search: SEARCH }).call, { setup, askHidden: noToken, say: l => lines.push(l), cli, keys });
  assert.equal(out.ok, true, out.problem);
  assert.equal(out.via, "cli");
  assert.deepEqual(deployedByCli, [`${REF}:fabrik-upgrade`, `${REF}:fabrik-apps`]);
  assert.deepEqual(keys.box.kept, []);
  assert.ok(lines.includes("Deployed fabrik-apps."), lines.join("\n"));
  assert.ok(!lines.some(l => /token/i.test(l)), lines.join("\n"));
});

test("a CLI that fails on the first function, before anything is deployed, gives way to the token; one that fails later stops the update", async t => {
  const api = await startManagementApi({ ref: REF, token: TOKEN });
  t.after(() => api.stop());
  const setup = signedSetup(t);
  const failing = { has: async () => true, deploy: async (_ref, f) => { throw new Error(`The Supabase CLI didn't deploy ${f.name}: unexpected flag.`); }, list: async () => [] };
  const lines = [];
  const out = await update(["--apply"], projectOf(t, setup, ["fabrik-apps"]), upgrader({ fabrik: fabrikUpTo(), file_search: SEARCH }).call,
    { setup, askHidden: async () => TOKEN, say: l => lines.push(l), base: api.url, cli: failing, keys: noKeychain() });
  assert.equal(out.ok, true, out.problem);
  assert.equal(out.via, "prompt");
  assert.ok(lines.includes("The Supabase CLI didn't deploy fabrik-apps: unexpected flag. fabrik deploys with a token instead."), lines.join("\n"));
  let n = 0;
  const later = { has: async () => true, deploy: async (_ref, f) => { if (n++) throw new Error(`The Supabase CLI didn't deploy ${f.name}: boom.`); }, list: async () => [] };
  const stopped = await update(["--apply"], projectOf(t, setup, ["fabrik-apps", "fabrik-upgrade"]), upgrader({ fabrik: fabrikUpTo(), file_search: SEARCH }).call,
    { setup, askHidden: noToken, cli: later, keys: noKeychain() });
  assert.equal(stopped.ok, false);
  assert.deepEqual(stopped.deployed, ["fabrik-upgrade"]);
  assert.match(stopped.problem, /didn't deploy fabrik-apps: boom/);
});

test("on a Mac the token asked once is kept, and the next update with a changed function deploys with it and asks for nothing", async t => {
  const api = await startManagementApi({ ref: REF, token: TOKEN });
  t.after(() => api.stop());
  const setup = signedSetup(t);
  const keys = keychain();
  const lines = [];
  const first = await update(["--apply"], projectOf(t, setup, ["fabrik-apps"]), upgrader({ fabrik: fabrikUpTo(), file_search: SEARCH }).call,
    { setup, askHidden: async () => TOKEN, say: l => lines.push(l), base: api.url, cli: noCli, keys });
  assert.equal(first.ok, true, first.problem);
  assert.deepEqual(keys.box.kept, [TOKEN]);
  assert.ok(lines.some(l => l.includes("fabrik keeps it in your login Keychain")), lines.join("\n"));
  assert.ok(lines.some(l => /^fabrik keeps the token in your login Keychain/.test(l)), lines.join("\n"));
  assert.ok(!lines.some(l => l.startsWith("Delete the access token")), lines.join("\n"));
  const second = await update(["--apply"], projectOf(t, setup, ["fabrik-apps"]), upgrader({ fabrik: fabrikUpTo(), file_search: SEARCH }).call,
    { setup, askHidden: noToken, base: api.url, cli: noCli, keys });
  assert.equal(second.ok, true, second.problem);
  assert.equal(second.via, "keychain");
  assert.deepEqual(second.deployed, ["fabrik-apps"]);
});

test("a kept token Supabase refuses is deleted, update says so, asks again, and keeps the new one", async t => {
  const api = await startManagementApi({ ref: REF, token: TOKEN });
  t.after(() => api.stop());
  const setup = signedSetup(t);
  const keys = keychain("sbp_deleted0000000000000000");
  const lines = [];
  let asked = 0;
  const out = await update(["--apply"], projectOf(t, setup, ["fabrik-apps"]), upgrader({ fabrik: fabrikUpTo(), file_search: SEARCH }).call,
    { setup, askHidden: async () => { asked++; return TOKEN; }, say: l => lines.push(l), base: api.url, cli: noCli, keys });
  assert.equal(out.ok, true, out.problem);
  assert.equal(asked, 1);
  assert.equal(keys.box.forgot, 1);
  assert.deepEqual(keys.box.kept, [TOKEN]);
  assert.ok(lines.includes("Supabase refused the token kept in your login Keychain, so fabrik deleted it."), lines.join("\n"));
});

test("update --forget deletes the kept token and says to delete it on Supabase's tokens page too", async t => {
  const keys = keychain("sbp_kept000000000000000000");
  const out = await update(["--forget"], project(t), async () => { throw new Error("called fabrik-upgrade"); }, { keys });
  assert.equal(out.ok, true);
  assert.equal(out.forgotten, true);
  assert.equal(keys.box.token, null);
  assert.match(out.said, /^fabrik deleted the token it kept in your login Keychain\. Delete the token on Supabase's account tokens page too: https:\/\/supabase\.com\/dashboard\/account\/tokens$/);
  assert.equal((await update(["--forget"], project(t), async () => ({}), { keys })).forgotten, false);
});

test("update --apply refuses to deploy a function whose file differs from the signed list, naming the file, and deploys nothing", async t => {
  const setup = signedSetup(t);
  const file = join(setup, "functions", "fabrik-apps", "tool.ts");
  const folder = projectOf(t, setup, ["fabrik-apps"]);
  writeFileSync(file, `${readFileSync(file, "utf8")}// one line more\n`);
  const cli = { has: async () => true, deploy: async () => { throw new Error("deployed"); }, list: async () => [] };
  const out = await update(["--apply"], folder, upgrader({ fabrik: fabrikUpTo(), file_search: SEARCH }).call, { setup, askHidden: noToken, cli, keys: noKeychain() });
  assert.equal(out.ok, false);
  assert.equal(out.problem, `${file} differs from the signed list of fabrik's function files, so no function was deployed.`);
  const list = join(setup, "functions", "FUNCTIONS.sha256");
  writeFileSync(list, build.functionsList(setup));
  const forged = await update(["--apply"], folder, upgrader({ fabrik: fabrikUpTo(), file_search: SEARCH }).call, { setup, askHidden: noToken, cli, keys: noKeychain() });
  assert.equal(forged.problem, `${list} doesn't match its signature, so no function was deployed.`);
});

test("update in a folder with no project file refuses, naming the file", async t => {
  const folder = mkdtempSync(join(tmpdir(), "fabrik-update-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const out = await update(["--check"], folder, async () => ({}));
  assert.equal(out.ok, false);
  assert.match(out.problem, /\.fabrik-setup-project\.json is missing or unreadable/);
});

function signedIn(t) {
  const folder = mkdtempSync(join(tmpdir(), "fabrik-update-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeActorFile(folder, { projectRef: REF, email: "ada@example.test" });
  return folder;
}

test("update --check in a signed-in folder with no project file answers as a first update: every function, first true, and writes nothing", async t => {
  const folder = signedIn(t);
  const out = await update(["--check"], folder, upgrader({ fabrik: fabrikUpTo(), file_search: [...SEARCH] }).call);
  assert.equal(out.ok, true, out.problem);
  assert.equal(out.first, true);
  assert.deepEqual([...out.functions].sort(), FUNCTIONS.map(f => f.name).filter(n => n !== "fabrik-setup").sort());
  assert.equal(existsSync(join(folder, PROJECT_FILE)), false);
});

test("a first update is refused when the project holds an upgrade this plugin doesn't ship, and nothing is deployed or written", async t => {
  const folder = signedIn(t);
  const api = await startManagementApi({ ref: REF, token: TOKEN });
  t.after(() => api.stop());
  const { call, sent } = upgrader({ fabrik: [...fabrikUpTo(), "9999-from-a-newer-release"], file_search: [...SEARCH] });
  for (const flag of ["--check", "--apply"]) {
    const out = await update([flag], folder, call, { askHidden: noToken, base: api.url, cli: noCli, keys: noKeychain() });
    assert.equal(out.ok, false, flag);
    assert.match(out.problem, /newer than the fabrik plugin on this computer: it holds 9999-from-a-newer-release/);
  }
  assert.equal(sent.filter(b => !b.list).length, 0);
  assert.equal(api.calls.length, 0);
  assert.equal(existsSync(join(folder, PROJECT_FILE)), false);
});

test("a first update is refused when the project's card pages and guides are newer than the plugin's", async t => {
  const folder = signedIn(t);
  const out = await update(["--apply"], folder, upgrader({ fabrik: fabrikUpTo(), file_search: [...SEARCH] }, { content: SERIAL + 1 }).call, { askHidden: noToken });
  assert.equal(out.ok, false);
  assert.match(out.problem, /newer than the fabrik plugin on this computer\. Update the plugin first/);
  assert.equal(existsSync(join(folder, PROJECT_FILE)), false);
});

test("a folder that has updated before is refused too when the project holds a later upgrade, and nothing is sent or deployed", async t => {
  const folder = project(t, ["fabrik-apps"]);
  const { call, sent } = upgrader({ fabrik: [...fabrikUpTo(), "9999-from-a-newer-release"], file_search: [...SEARCH] });
  for (const flag of ["--check", "--apply"]) {
    const out = await update([flag], folder, call, { askHidden: noToken });
    assert.equal(out.ok, false, flag);
    assert.match(out.problem, /newer than the fabrik plugin on this computer: it holds 9999-from-a-newer-release/);
  }
  assert.equal(sent.filter(b => !b.list).length, 0);
});

test("an upgrade the plugin doesn't ship, numbered no later than its own, is no sign of a newer project", async t => {
  const out = await update(["--check"], project(t), upgrader({ fabrik: [...fabrikUpTo(), "0048-an-old-name"], file_search: [...SEARCH] }).call);
  assert.equal(out.ok, true, out.problem);
  assert.equal(out.behind, false);
});

test("a first update stopped before any deploy stays a first update: the next run still refuses a newer project", async t => {
  const folder = signedIn(t);
  const stopped = await update(["--apply"], folder, upgrader({ fabrik: fabrikUpTo(), file_search: [...SEARCH] }).call,
    { askHidden: async () => "", cli: noCli, keys: noKeychain() });
  assert.equal(stopped.ok, false);
  assert.match(stopped.problem, /No token was pasted/);
  const again = await update(["--check"], folder, upgrader({ fabrik: fabrikUpTo(), file_search: [...SEARCH] }).call);
  assert.equal(again.first, true);
});

test("update --check in a signed-in folder with no project file, on an up-to-date project, answers behind false", async t => {
  const out = await update(["--check"], signedIn(t), upgrader({ fabrik: fabrikUpTo(), file_search: [...SEARCH] }).call);
  assert.equal(out.ok, true, out.problem);
  assert.equal(out.first, true);
  assert.equal(out.behind, false);
});

test("update --check in a signed-in folder with no project file, on a project that lacks an upgrade, answers behind true", async t => {
  const out = await update(["--check"], signedIn(t), upgrader({ fabrik: fabrikUpTo(8), file_search: [...SEARCH] }).call);
  assert.equal(out.first, true);
  assert.equal(out.behind, true);
});

test("update in a folder whose sign-in file is broken names that file's problem", async t => {
  const folder = mkdtempSync(join(tmpdir(), "fabrik-update-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, ".fabrik-actor.json"), "not json");
  const out = await update(["--check"], folder, async () => { throw new Error("called fabrik-upgrade"); });
  assert.equal(out.ok, false);
  assert.match(out.problem, /\.fabrik-actor\.json is not JSON/);
});

test("aboutOf puts an upgrade's name in words", () => {
  assert.equal(aboutOf("0099-made-up-thing"), "Made up thing");
});

function signedSetup(t) {
  const setup = mkdtempSync(join(tmpdir(), "fabrik-update-signed-"));
  t.after(() => rmSync(setup, { recursive: true, force: true }));
  cpSync(SETUP_FOLDER, setup, { recursive: true });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pub = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("base64");
  for (const fn of ["fabrik-upgrade", "fabrik-apps"]) {
    const file = join(setup, "functions", fn, "upgrade-key.ts");
    writeFileSync(file, readFileSync(file, "utf8").replace(/^export const UPGRADE_PUBLIC_KEY = .*$/m, `export const UPGRADE_PUBLIC_KEY = "${pub}";`));
  }
  const list = join(setup, "functions", "FUNCTIONS.sha256");
  writeFileSync(list, build.functionsList(setup));
  writeFileSync(`${list}.sig`, `${sign(null, readFileSync(list), privateKey).toString("base64")}\n`);
  for (const series of ["upgrades", "file-search-upgrades"]) {
    for (const f of readdirSync(join(setup, series)).filter(f => f.endsWith(".sql"))) {
      const sig = join(setup, series, f.replace(/\.sql$/, ".sig"));
      if (!existsSync(sig)) writeFileSync(sig, "c2lnbmVkIGJ5IHRoZSB0ZXN0\n");
    }
  }
  return setup;
}

function projectOf(t, setup, stale = []) {
  const folder = mkdtempSync(join(tmpdir(), "fabrik-update-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const functions = Object.fromEntries(build.functions(setup).map(f => [f.name, stale.includes(f.name) ? "0".repeat(64) : functionHash(f)]));
  writeFileSync(join(folder, PROJECT_FILE), JSON.stringify({ ref: REF, name: "fabrik", functions }));
  return folder;
}

function keychain(start = null, { can = true } = {}) {
  const box = { token: start, kept: [], forgot: 0 };
  return { box, can, kept: async () => box.token, keep: async (_ref, token) => { box.token = token; box.kept.push(token); return true; }, forget: async () => { box.forgot++; const had = !!box.token; box.token = null; return had; } };
}
const noKeychain = () => keychain(null, { can: false });
const noCli = { has: async () => false, deploy: async () => { throw new Error("the CLI was used"); }, list: async () => [] };

function setupWithContent(t, serial, { signed = true } = {}) {
  const setup = mkdtempSync(join(tmpdir(), "fabrik-update-setup-"));
  t.after(() => rmSync(setup, { recursive: true, force: true }));
  cpSync(SETUP_FOLDER, setup, { recursive: true });
  const file = join(setup, "content", "content.json");
  const bundle = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, `${JSON.stringify({ ...bundle, serial }, null, 1)}\n`);
  rmSync(`${file}.sig`, { force: true });
  if (signed) writeFileSync(`${file}.sig`, "c2lnbmVkIGJ5IHRoZSB0ZXN0\n");
  for (const series of ["upgrades", "file-search-upgrades"]) {
    for (const f of readdirSync(join(setup, series)).filter(f => f.endsWith(".sql"))) {
      const sig = join(setup, series, f.replace(/\.sql$/, ".sig"));
      if (!existsSync(sig)) writeFileSync(sig, "c2lnbmVkIGJ5IHRoZSB0ZXN0\n");
    }
  }
  return setup;
}

test("update --check lists the content bundle when it is newer than the project's, and behind is true for it alone", async t => {
  const setup = setupWithContent(t, SERIAL + 1);
  const { call } = upgrader({ fabrik: fabrikUpTo(), file_search: SEARCH });
  const out = await update(["--check"], project(t), call, { setup });
  assert.equal(out.ok, true, out.problem);
  assert.equal(out.content, SERIAL + 1);
  assert.equal(out.behind, true);
  assert.deepEqual(out.functions, []);
  assert.deepEqual(out.upgrades, []);
  const same = await update(["--check"], project(t), upgrader({ fabrik: fabrikUpTo(), file_search: SEARCH }, { content: SERIAL + 1 }).call, { setup });
  assert.equal(same.content, null);
  assert.equal(same.behind, false);
});

test("update --apply sends a newer content bundle after the upgrades, with no token and no deploy, and the next check is up to date", async t => {
  const setup = setupWithContent(t, SERIAL + 1);
  const folder = project(t);
  const up = upgrader({ fabrik: fabrikUpTo(28), file_search: SEARCH }, { content: SERIAL });
  const lines = [];
  const out = await update(["--apply"], folder, up.call, { setup, askHidden: noToken, say: l => lines.push(l) });
  assert.equal(out.ok, true, out.problem);
  assert.deepEqual(out.deployed, []);
  assert.deepEqual(out.applied, ["0029-served-content", "0030-embed-on-the-device", "0031-job-queue", "0032-sources", "0033-sources-fixes", "0034-matches-and-renames", "0035-keep-current", "0036-intake", "0037-new-key-needs-fields", "0038-fetched-rows-win", "0039-triage-by-job-holder", "0040-file-items-added-lines", "0041-chat-first-read-save-history", "0042-text-on-the-device", "0043-extract-jobs", "0044-bounded-job-sweep", "0045-connector-refresh", "0046-pulls-connector-only", "0047-pulls-by-account", "0048-work-status", "0049-read-grants-plan", "0050-grant-lookup", "0051-slack", "0052-claim-counts-by-file", "0053-archived-chats-not-triaged", "0054-slack-approvals", "0055-record-embeddings", "0056-remove-slack-approvals", "0057-calendar", "0058-dismiss-failed-jobs", "0059-connections-on-the-device", "0060-slack-channel-scopes", "0061-brand", "0062-agent-look", "0063-database-summary", "0064-jobs-back-to-computers", "0065-authored-by", "0066-retire-relations", "0067-tasks-link-projects", "0068-contact-export-pages", "0069-find-then-check", "0070-poker", "0071-poker-betting", "0072-poker-betting-kept-first", "0073-poker-claude-turn", "0074-constitution", "0075-constitution-register", "0076-summary-records-by-index", "0077-objectives", "0078-objective-task-origin", "0079-send-later", "0080-social-posts", "0081-constitution-principles", "0082-agent-quick-questions", "0083-record-names-in-order", "0084-retry-failed-hosted-jobs", "0085-alerts", "0086-coming-events", "0087-calendar-fixes", "0088-stale-save-code", "0089-project-health", "0090-repeat-only", "0091-calendar-approval", "0092-booking-page", "0093-booking-confirmations", "0094-booking-several"]);
  assert.equal(out.content, SERIAL + 1);
  const writes = up.sent.filter(b => !b.list);
  assert.equal(writes.at(-1).content, true, "the bundle goes after the upgrades");
  assert.equal(writes.at(-1).text, readFileSync(join(setup, "content", "content.json"), "utf8"));
  assert.equal(writes.at(-1).signature, "c2lnbmVkIGJ5IHRoZSB0ZXN0");
  assert.ok(lines.includes(`Sent the card pages and guides, content ${SERIAL + 1}.`), lines.join("\n"));
  const after = await update(["--check"], folder, up.call, { setup });
  assert.equal(after.behind, false);
});

test("update sends no unsigned content bundle, and --check names it among the unsigned", async t => {
  const setup = setupWithContent(t, SERIAL + 1, { signed: false });
  const up = upgrader({ fabrik: fabrikUpTo(), file_search: SEARCH });
  const checked = await update(["--check"], project(t), up.call, { setup });
  assert.equal(checked.content, null);
  assert.ok(checked.unsigned.includes("content.json"), JSON.stringify(checked.unsigned));
  const out = await update(["--apply"], project(t), up.call, { setup, askHidden: noToken });
  assert.equal(out.ok, true, out.problem);
  assert.equal(out.content, null);
  assert.ok(up.sent.every(b => !b.content));
  assert.equal(checked.current, false);
  assert.equal(updatedWords(out), "fabrik left out what this release holds with no signature: content.json.");
});

test("with Windows line endings, a plugin that is behind is named first, and the newest one is asked to be checked out again", async t => {
  const setup = mkdtempSync(join(tmpdir(), "fabrik-crlf-"));
  t.after(() => rmSync(setup, { recursive: true, force: true }));
  const from = join(SETUP_FOLDER, "functions"), to = join(setup, "functions");
  mkdirSync(join(to, "fabrik-upgrade"), { recursive: true });
  cpSync(join(from, "fabrik-upgrade", "upgrade-key.ts"), join(to, "fabrik-upgrade", "upgrade-key.ts"));
  cpSync(join(from, "FUNCTIONS.sha256.sig"), join(to, "FUNCTIONS.sha256.sig"));
  writeFileSync(join(to, "FUNCTIONS.sha256"), readFileSync(join(from, "FUNCTIONS.sha256"), "utf8").replaceAll("\n", "\r\n"));
  const none = async () => { throw new Error("called the project"); };
  const old = async () => ({ installed: "0.99.0", newest: "0.146.0", behind: true });
  const checked = await update(["--check"], project(t), none, { setup, plugin: old });
  assert.equal(checked.ok, true, checked.problem);
  assert.equal(checked.plugin.behind, true);
  assert.match((await update(["--apply"], project(t), none, { setup, plugin: old })).problem, /is 0\.99\.0, and the newest release is 0\.146\.0\. Update the plugin first/);
  for (const flag of ["--check", "--apply"]) assert.match((await update([flag], project(t), none, { setup })).problem, /Windows line endings/);
});

test("a content bundle fabrik-upgrade refuses stops the update, saying why", async t => {
  const setup = setupWithContent(t, SERIAL + 1);
  const up = upgrader({ fabrik: fabrikUpTo(), file_search: SEARCH });
  const call = async body => body.content ? { ok: false, problem: "This content bundle's signature does not match the upgrade key, or the file was changed after it was signed, so it was not saved." } : up.call(body);
  const out = await update(["--apply"], project(t), call, { setup, askHidden: noToken });
  assert.equal(out.ok, false);
  assert.match(out.problem, new RegExp(`^The card pages and guides, content ${SERIAL + 1}, were not sent: This content bundle's signature does not match`));
});

test("a change to card.ts, guides.ts or content-serial.ts alone leaves fabrik-apps as deployed, and a change to its code does not", async t => {
  const setup = setupWithContent(t, SERIAL + 1);
  const folder = mkdtempSync(join(tmpdir(), "fabrik-update-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const fns = build.functions(setup);
  writeFileSync(join(folder, PROJECT_FILE), JSON.stringify({ ref: REF, name: "fabrik", functions: Object.fromEntries(fns.map(f => [f.name, functionHash(f)])) }));
  const apps = join(setup, "functions", "fabrik-apps");
  for (const name of ["card.ts", "guides.ts", "content-serial.ts"]) writeFileSync(join(apps, name), `${readFileSync(join(apps, name), "utf8")}// changed\n`);
  const { call } = upgrader({ fabrik: fabrikUpTo(), file_search: SEARCH }, { content: SERIAL + 1 });
  assert.deepEqual((await update(["--check"], folder, call, { setup })).functions, []);
  writeFileSync(join(apps, "tool.ts"), `${readFileSync(join(apps, "tool.ts"), "utf8")}// changed\n`);
  assert.deepEqual((await update(["--check"], folder, call, { setup })).functions, ["fabrik-apps"]);
});

test("the release's FUNCTIONS.sha256 and content.json are what build.mjs makes, card.ts and guides.ts hold the bundle's pages, and each signature verifies against the upgrade key", () => {
  assert.equal(readFileSync(join(SETUP_FOLDER, "functions", "FUNCTIONS.sha256"), "utf8"), build.functionsList(SETUP_FOLDER), "run node setup/build.mjs functions-list, and sign it");
  const text = readFileSync(join(SETUP_FOLDER, "content", "content.json"), "utf8");
  const bundle = JSON.parse(text);
  assert.equal(build.contentSource({ committed: bundle }), text, "run node setup/build.mjs content, and sign it");
  assert.match(readFileSync(join(SETUP_FOLDER, "functions", "fabrik-apps", "content-serial.ts"), "utf8"), new RegExp(`BUILT_SERIAL = ${bundle.serial};`));
  assert.equal(readFileSync(build.KEY_COPY, "utf8"), readFileSync(join(SETUP_FOLDER, "functions", "fabrik-upgrade", "upgrade-key.ts"), "utf8"));
  assert.deepEqual(bundle.guides, build.readGuides());
  assert.deepEqual(bundle.cards, build.readCards());
  const raw = /UPGRADE_PUBLIC_KEY = "([^"]+)"/.exec(readFileSync(join(SETUP_FOLDER, "functions", "fabrik-upgrade", "upgrade-key.ts"), "utf8"))[1];
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(raw, "base64").toString("base64url") }, format: "jwk" });
  for (const file of [join(SETUP_FOLDER, "functions", "FUNCTIONS.sha256"), join(SETUP_FOLDER, "content", "content.json")]) {
    assert.ok(verify(null, readFileSync(file), key, Buffer.from(readFileSync(`${file}.sig`, "utf8").trim(), "base64")), `${file}.sig doesn't verify: sign it with node scripts/sign-upgrade.mjs --beside`);
  }
});

test("update --apply on Nano compute applies no upgrade that builds a vector index, and says to move the database to Micro; on Micro it applies it", async t => {
  const api = await startManagementApi({ ref: REF, token: TOKEN, compute: { [REF]: "ci_nano" } });
  t.after(() => api.stop());
  const { setup, folder } = withIndexUpgrade(t);
  const nano = upgrader({ fabrik: fabrikUpTo(), file_search: [...SEARCH] });
  const stopped = await update(["--apply"], folder, nano.call, { setup, askHidden: noToken, base: api.url, cli: noCli, keys: keychain(TOKEN) });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.problem, COMPUTE_STOP);
  assert.ok(!nano.sent.some(b => b.sql), "no upgrade was sent");
  api.state.compute[REF] = "ci_micro";
  const micro = upgrader({ fabrik: fabrikUpTo(), file_search: [...SEARCH] });
  const applied = await update(["--apply"], folder, micro.call, { setup, askHidden: noToken, base: api.url, cli: noCli, keys: keychain(TOKEN) });
  assert.equal(applied.ok, true, applied.problem);
  assert.deepEqual(applied.applied, ["9999-made-up-index"]);
});

function withIndexUpgrade(t) {
  const setup = mkdtempSync(join(tmpdir(), "fabrik-update-index-"));
  t.after(() => rmSync(setup, { recursive: true, force: true }));
  cpSync(SETUP_FOLDER, setup, { recursive: true });
  writeFileSync(join(setup, "file-search-upgrades", "9999-made-up-index.sql"), "-- A made-up upgrade that builds an index.\ncreate index made_up on file_search.chunk using hnsw (embedding vector_cosine_ops);\n");
  writeFileSync(join(setup, "file-search-upgrades", "9999-made-up-index.sig"), "made-up-signature\n");
  return { setup, folder: projectOf(t, setup) };
}

test("update --apply where Supabase refuses to read the compute size: it says it could not tell, and applies the index upgrade", async t => {
  const api = await startManagementApi({ ref: REF, token: TOKEN, compute: { [REF]: "ci_nano" },
    refuse: { method: "GET", path: "/billing/addons", status: 403, message: "Your token lacks the scope for billing." } });
  t.after(() => api.stop());
  const { setup, folder } = withIndexUpgrade(t);
  const lines = [];
  const run = upgrader({ fabrik: fabrikUpTo(), file_search: [...SEARCH] });
  const out = await update(["--apply"], folder, run.call, { setup, askHidden: noToken, say: l => lines.push(l), base: api.url, cli: noCli, keys: keychain(TOKEN) });
  assert.equal(out.ok, true, out.problem);
  assert.deepEqual(out.applied, ["9999-made-up-index"]);
  assert.ok(lines.includes("Supabase did not give the project's compute size: Your token lacks the scope for billing."), lines.join("\n"));
});

test("update --apply with an index upgrade and no token to read the compute size: it says it could not tell, and applies it", async t => {
  const { setup, folder } = withIndexUpgrade(t);
  const lines = [];
  const run = upgrader({ fabrik: fabrikUpTo(), file_search: [...SEARCH] });
  const out = await update(["--apply"], folder, run.call, { setup, askHidden: noToken, say: l => lines.push(l), base: "http://127.0.0.1:9", cli: noCli, keys: keychain() });
  assert.equal(out.ok, true, out.problem);
  assert.deepEqual(out.applied, ["9999-made-up-index"]);
  assert.ok(lines.some(l => l.startsWith("fabrik could not read the project's compute size")), lines.join("\n"));
});
