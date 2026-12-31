import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { accountsFile, pagesProject, putUpSignInPage, wranglerCommand, wranglerHome } from "../cli/sign-in-page.mjs";
import { workerFolder } from "../cli/chat-domain.mjs";

const REF = "abcdefghijklmnopqrst";
const NAME = pagesProject(REF);
const CONFIRM = "Type 'yes' to put this fabrik's sign-in page on Olive's Account (acc-1). Every later run puts its pages there too: ";

const WRANGLER = `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const state = new URL("wrangler-state.json", import.meta.url);
const s = JSON.parse(readFileSync(state, "utf8"));
const args = process.argv.slice(2);
const legacy = join(homedir(), ".wrangler");
const dir = existsSync(legacy) ? legacy : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), ".wrangler");
const other = existsSync(join(dir, "config", "other.json")) ? JSON.parse(readFileSync(join(dir, "config", "other.json"), "utf8")) : null;
appendFileSync(new URL("wrangler.log", import.meta.url), JSON.stringify({ args, tty: Boolean(process.stdin.isTTY), noSkills: process.env.WRANGLER_NO_SKILLS_UPDATE_PROMPTS ?? null, cwd: process.cwd(), xdg: process.env.XDG_CONFIG_HOME, dir, token: process.env.CLOUDFLARE_API_TOKEN ?? process.env.CF_API_TOKEN ?? null, account: process.env.CLOUDFLARE_ACCOUNT_ID ?? null }) + "\\n");
const save = () => writeFileSync(state, JSON.stringify(s));
const cmd = args.join(" ");
if (cmd === "whoami --json") {
  if (other) { console.log(JSON.stringify({ loggedIn: true, email: other.email, accounts: other.accounts })); process.exit(0); }
  if (!s.signedIn) { console.log(JSON.stringify({ loggedIn: false })); process.exit(1); }
  console.log(JSON.stringify({ loggedIn: true, email: "olive@owner.example", accounts: s.accounts, ...(s.scopes ? { tokenPermissions: s.scopes } : {}) }));
} else if (args[0] === "login") { mkdirSync(join(dir, "config"), { recursive: true }); writeFileSync(join(dir, "config", "default.toml"), "fabrik"); s.signedIn = s.loginWorks; if (s.scopes) s.scopes = [...(s.grants ?? args.slice(2)), "offline_access"]; save(); }
else if (cmd === "pages project list --json") {
  console.log(JSON.stringify(s.projects.map(p => ({ "Project Name": p, "Project Domains": p + "-3x7.pages.dev", "Git Provider": "No" }))));
} else if (args.slice(0, 3).join(" ") === "pages project create") {
  if (s.unverified) { console.error("\\u001b[31mX [ERROR]\\u001b[0m A request to the Cloudflare API (/accounts/acc-1/pages/projects) failed.\\n\\n  Your user email must been verified [code: 8000077]\\n\\n  If you think this is a bug, please open an issue at: https://github.com/cloudflare/workers-sdk/issues/new/choose"); process.exit(1); }
  s.projects.push(args[3]); save(); console.log("Successfully created the project."); }
else if (args.slice(0, 2).join(" ") === "pages deploy") {
  if (s.refuseDeploy) { console.error("\\u001b[31m✘ [ERROR]\\u001b[0m A request to the Cloudflare API failed. Project not found. [code: 8000007]"); process.exit(1); }
  s.deployed = args[2]; save(); console.log("✨ Deployment complete!");
} else { console.error("unexpected: " + cmd); process.exit(9); }
`;

function stage(t, state, env = process.env) {
  const dir = mkdtempSync(join(tmpdir(), "fabrik-wrangler-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "wrangler.mjs"), WRANGLER);
  writeFileSync(join(dir, "wrangler-state.json"), JSON.stringify({ signedIn: true, loginWorks: true, accounts: [{ id: "acc-1", name: "Olive's Account" }], projects: [], ...state }));
  const page = join(dir, "sign-in");
  mkdirSync(page);
  const said = [], asked = [];
  const answers = [];
  const go = (options = {}) => putUpSignInPage({ ref: REF, folder: page }, {
    say: line => said.push(line), ask: async prompt => { asked.push(prompt); return answers.shift() ?? ""; },
    wrangler: [process.execPath, join(dir, "wrangler.mjs")], home: join(dir, "home"), env, ...options,
  });
  const log = () => readFileSync(join(dir, "wrangler.log"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  const st = () => JSON.parse(readFileSync(join(dir, "wrangler-state.json"), "utf8"));
  const otherSignIn = (folder, who) => { mkdirSync(join(folder, "config"), { recursive: true }); writeFileSync(join(folder, "config", "other.json"), JSON.stringify(who)); };
  return { go, said, asked, answers, log, st, page, home: join(dir, "home"), dir, otherSignIn };
}

test("no one signed in: the browser sign-in runs, the project is made, the page deployed and its address read, all under fabrik's own Wrangler sign-in", async t => {
  const s = stage(t, { signedIn: false });
  s.answers.push("yes");
  assert.equal(await s.go(), `https://${NAME}-3x7.pages.dev`);
  assert.deepEqual(s.log().map(x => x.args.join(" ")), ["whoami --json", "login --scopes account:read user:read pages:write zone:read workers:write workers_scripts:write", "whoami --json", "pages project list --json",
    `pages project create ${NAME} --production-branch main`, `pages deploy ${s.page} --project-name ${NAME} --branch main`, "pages project list --json"]);
  assert.ok(s.log().every(x => x.xdg === wranglerHome(s.home)), "every call uses fabrik's own sign-in");
  assert.ok(s.log().every(x => x.tty === false && x.noSkills === "true"), JSON.stringify(s.log()));
  assert.ok(s.log().every(x => realpathSync(x.cwd) === realpathSync(join(wranglerHome(s.home), "run"))), JSON.stringify(s.log().map(x => x.cwd)));
  assert.equal(s.st().deployed, s.page);
  assert.ok(s.said.includes("A browser window opens for Cloudflare. Sign in, or make a free account, and allow Wrangler. Then come back here."), s.said.join("\n"));
  assert.ok(s.said.includes("Signed in to Cloudflare as olive@owner.example."), s.said.join("\n"));
  assert.deepEqual(s.asked, [CONFIRM]);
});

function windowsNode(dir) {
  const execPath = join(dir, "nodejs", "node.exe");
  const npx = join(dir, "nodejs", "node_modules", "npm", "bin", "npx-cli.js");
  mkdirSync(dirname(npx), { recursive: true });
  if (process.platform === "win32") copyFileSync(process.execPath, execPath);
  else symlinkSync(process.execPath, execPath);
  return { execPath, npx, wrangler: wranglerCommand({ platform: "win32", execPath }) };
}

const onlyNpxCmd = dir => {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "npx.cmd"), "@exit /b 0\r\n");
  return { ...process.env, PATH: bin, Path: bin };
};

test("on Windows, where PATH holds npx.cmd and no npx, npm's own npx runs under the Node in use and the page goes up", async t => {
  const s = stage(t);
  const node = windowsNode(s.dir);
  writeFileSync(node.npx, `const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] !== "--yes" || !/^wrangler@\\d+\\.\\d+\\.\\d+$/.test(args[1])) { console.error("unexpected: " + args.join(" ")); process.exit(9); }
process.exit(spawnSync(process.execPath, [${JSON.stringify(join(s.dir, "wrangler.mjs"))}, ...args.slice(2)], { stdio: "inherit" }).status);
`);
  s.answers.push("yes");
  assert.equal(await s.go({ wrangler: node.wrangler, env: onlyNpxCmd(s.dir) }), `https://${NAME}-3x7.pages.dev`);
  assert.equal(s.st().deployed, s.page);
});

test("npx missing: the message names where it was looked for, on Windows and elsewhere", async t => {
  const s = stage(t);
  const node = windowsNode(s.dir);
  const env = onlyNpxCmd(s.dir);
  const again = "Install Node.js again from https://nodejs.org, open a new terminal, then run this command again.";
  await assert.rejects(s.go({ wrangler: node.wrangler, env }), { message: `npx, which comes with Node.js, is not at ${node.npx}. ${again}` });
  await assert.rejects(s.go({ wrangler: wranglerCommand({ platform: "linux" }), env }), { message: `npx, which comes with Node.js, is not on this terminal's PATH. ${again}` });
  assert.ok(!existsSync(join(s.dir, "wrangler.log")), "Wrangler was never run");
});

test("signed in, with the project there: no sign-in, no second project, the page deployed again", async t => {
  const s = stage(t, { projects: [NAME] });
  s.answers.push("yes");
  assert.equal(await s.go(), `https://${NAME}-3x7.pages.dev`);
  assert.ok(!s.log().some(x => x.args[0] === "login" || x.args.includes("create")), JSON.stringify(s.log()));
  assert.ok(s.log().every(x => x.account === "acc-1" || x.args[0] === "whoami"), "the one account is named on each call after whoami");
});

test("a sign-in from before fabrik put the chat pages on a Worker signs in again once, asking for the Worker scopes, and a full one doesn't", async t => {
  const s = stage(t, { scopes: ["user:read", "offline_access", "account:read", "pages:write", "zone:read"] });
  s.answers.push("yes");
  await s.go();
  assert.deepEqual(s.log().filter(x => x.args[0] === "login").map(x => x.args.join(" ")), ["login --scopes account:read user:read pages:write zone:read workers:write workers_scripts:write"]);
  assert.ok(s.said.includes("fabrik needs Cloudflare's permission to read your domains and put your chat pages on them. A browser window opens for Cloudflare. Allow Wrangler, then come back here."), s.said.join("\n"));
  await s.go();
  assert.equal(s.log().filter(x => x.args[0] === "login").length, 1, "the second run signs in no more");
});

test("a sign-in that still lacks the Worker scopes stops and says so, rather than going on without them", async t => {
  const s = stage(t, { scopes: ["user:read", "offline_access", "account:read", "pages:write", "zone:read"], grants: ["account:read", "user:read", "pages:write", "zone:read"] });
  await assert.rejects(s.go(), { message: "Cloudflare's sign-in didn't give fabrik workers:write and workers_scripts:write. Run the command again, and allow Wrangler everything it asks for in the browser." });
  assert.ok(!s.log().some(x => x.args[0] === "pages"), "nothing is put up");
});

test("a sign-in with one account names it and asks before the first deploy, saves it once agreed, and a later run asks nothing", async t => {
  const s = stage(t, { projects: [NAME] });
  s.answers.push(" Yes ");
  await s.go();
  assert.deepEqual(s.asked, [CONFIRM]);
  assert.ok(s.said.includes("fabrik's Cloudflare sign-in, olive@owner.example, has one Cloudflare account: Olive's Account (acc-1)."), s.said.join("\n"));
  assert.deepEqual(JSON.parse(readFileSync(accountsFile(s.home), "utf8")), { [REF]: { id: "acc-1", name: "Olive's Account" } });
  assert.ok(s.log().filter(x => x.args[0] === "pages").every(x => x.account === "acc-1"), JSON.stringify(s.log()));
  await s.go();
  assert.deepEqual(s.asked, [CONFIRM], "the second run asks nothing");
});

for (const answer of ["", "no", "y"]) {
  test(`a sign-in with one account, answered ${JSON.stringify(answer)}: nothing is put up or saved, and it says how to sign in to another account`, async t => {
    const s = stage(t, { projects: [NAME] });
    s.answers.push(answer);
    await assert.rejects(s.go(), { message: `fabrik put nothing up. To put this fabrik's pages on another Cloudflare account, delete the folder ${join(wranglerHome(s.home), ".wrangler")}. `
      + "Then run this command again in a terminal, and sign in in the browser as a person on that account." });
    assert.deepEqual(s.asked, [CONFIRM]);
    assert.ok(!s.log().some(x => x.args[0] === "pages"), "nothing is put up");
    assert.ok(!existsSync(accountsFile(s.home)), "no account is saved");
  });
}

test("with no terminal to answer on, a sign-in with one account puts nothing up and saves nothing", async t => {
  const s = stage(t, { projects: [NAME] });
  const run = putUpSignInPage({ ref: REF, folder: s.page }, { say: () => {}, ask: () => Promise.reject(new Error("This command needs an interactive terminal.")),
    wrangler: [process.execPath, join(s.dir, "wrangler.mjs")], home: s.home, env: process.env });
  await assert.rejects(run, { message: "This command needs an interactive terminal." });
  assert.ok(!s.log().some(x => x.args[0] === "pages"), "nothing is put up");
  assert.ok(!existsSync(accountsFile(s.home)), "no account is saved");
});

test("a sign-in that sees two accounts: the owner picks one by number, asked again off the list, and every call after names it", async t => {
  const s = stage(t, { accounts: [{ id: "acc-1", name: "Olive's Account" }, { id: "acc-2", name: "Olive's Business" }] });
  s.answers.push("5", "2");
  await s.go();
  assert.equal(s.asked.length, 2);
  assert.ok(s.said.includes("2. Olive's Business"), s.said.join("\n"));
  assert.ok(s.log().filter(x => x.args[0] === "pages").every(x => x.account === "acc-2"), JSON.stringify(s.log()));
});

test("a browser sign-in that does not finish: one plain line, and nothing created", async t => {
  const s = stage(t, { signedIn: false, loginWorks: false });
  await assert.rejects(s.go(), e => e.message === "Cloudflare's sign-in did not finish. Wrangler waits two minutes for you to sign in and allow it in the browser.");
  assert.ok(!s.log().some(x => x.args[0] === "pages"));
});

test("a new Cloudflare account whose email isn't verified: setup says how to verify it, and the next run asks nothing and puts the page up", async t => {
  const s = stage(t, { signedIn: false, unverified: true });
  s.answers.push("yes");
  await assert.rejects(s.go(), { message: "Cloudflare puts no page up until your account's email address, olive@owner.example, is verified. Open the email Cloudflare sent there when you made the account, and choose its link. "
    + "If you can't find it, check your spam folder. To get a new one, open My Profile at https://dash.cloudflare.com/profile and choose Send verification email. If My Profile already shows the address as verified, give Cloudflare's support the code 8000077. Otherwise, verify the address before you run this command again." });
  writeFileSync(join(s.dir, "wrangler-state.json"), JSON.stringify({ ...s.st(), unverified: false }));
  assert.equal(await s.go(), `https://${NAME}-3x7.pages.dev`);
  assert.deepEqual(s.asked, [CONFIRM], "the second run asks nothing");
});

test("a deploy Cloudflare refuses: Wrangler's own words, without its colour codes", async t => {
  const s = stage(t, { refuseDeploy: true });
  s.answers.push("yes");
  await assert.rejects(s.go(), e => e.message === "Putting your sign-in page up failed. Cloudflare's Wrangler said:\n✘ [ERROR] A request to the Cloudflare API failed. Project not found. [code: 8000007]");
});

test("a ~/.wrangler holding another person's Cloudflare sign-in, and a Cloudflare token in the environment, are never used, read or written", async t => {
  const dir = mkdtempSync(join(tmpdir(), "fabrik-home-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const legacy = join(dir, ".wrangler");
  const s = stage(t, { signedIn: false }, { ...process.env, HOME: dir, USERPROFILE: dir, CLOUDFLARE_API_TOKEN: "someone-else's", CF_API_TOKEN: "someone-else's", CLOUDFLARE_ACCOUNT_ID: "acc-other" });
  s.otherSignIn(legacy, { email: "other@else.example", accounts: [{ id: "acc-other", name: "Someone Else's Account" }] });
  s.answers.push("yes");
  const before = readFileSync(join(legacy, "config", "other.json"), "utf8");
  assert.equal(await s.go(), `https://${NAME}-3x7.pages.dev`);
  assert.ok(s.log().every(x => x.dir === join(wranglerHome(s.home), ".wrangler")), JSON.stringify(s.log().map(x => x.dir)));
  assert.ok(s.log().every(x => x.token === null), "no Cloudflare token from the environment reaches Wrangler");
  assert.ok(s.log().some(x => x.args[0] === "login"), "fabrik's own sign-in, empty, signs in through the browser");
  assert.ok(s.log().filter(x => x.args[0] === "pages").every(x => x.account === "acc-1"), JSON.stringify(s.log()));
  assert.equal(readFileSync(join(legacy, "config", "other.json"), "utf8"), before);
  assert.ok(!existsSync(join(legacy, "config", "default.toml")), "the browser sign-in is not written to ~/.wrangler");
  assert.ok(existsSync(join(wranglerHome(s.home), ".wrangler", "config", "default.toml")), "it is written to fabrik's own sign-in folder");
});

test("the account a project's pages go on is saved the first time, and a later sign-in without it stops, naming both, and puts nothing up", async t => {
  const s = stage(t, { projects: [NAME] });
  s.answers.push("yes");
  await s.go();
  assert.deepEqual(JSON.parse(readFileSync(accountsFile(s.home), "utf8")), { [REF]: { id: "acc-1", name: "Olive's Account" } });
  s.otherSignIn(join(wranglerHome(s.home), ".wrangler"), { email: "other@else.example", accounts: [{ id: "acc-other", name: "Someone Else's Account" }] });
  const calls = s.log().length;
  await assert.rejects(s.go(), { message: "fabrik's Cloudflare sign-in is other@else.example, with the Cloudflare account Someone Else's Account (acc-other), but this fabrik's pages are on the Cloudflare account Olive's Account (acc-1). fabrik put nothing up. "
    + `To sign fabrik in to Cloudflare as a person on Olive's Account, delete the folder ${join(wranglerHome(s.home), ".wrangler")}, then run this command again in a terminal, and sign in in the browser.` });
  assert.deepEqual(s.log().slice(calls).map(x => x.args.join(" ")), ["whoami --json"]);
});

test("a sign-in that sees several accounts, one of them the saved one: no question, and every call names the saved account", async t => {
  const s = stage(t, { projects: [NAME], accounts: [{ id: "acc-1", name: "Olive's Account" }, { id: "acc-2", name: "Olive's Business" }] });
  mkdirSync(wranglerHome(s.home), { recursive: true });
  writeFileSync(accountsFile(s.home), JSON.stringify({ [REF]: { id: "acc-2", name: "Olive's Business" } }));
  await s.go();
  assert.deepEqual(s.asked, []);
  assert.ok(s.log().filter(x => x.args[0] === "pages").every(x => x.account === "acc-2"), JSON.stringify(s.log()));
});

test("a project put up before accounts were saved keeps its chat Worker's account: a sign-in without it stops, and one with it saves it", async t => {
  const s = stage(t, { projects: [NAME], accounts: [{ id: "acc-1", name: "Olive's Account" }] });
  mkdirSync(workerFolder(REF, s.home), { recursive: true });
  writeFileSync(join(workerFolder(REF, s.home), "wrangler.json"), JSON.stringify({ name: "fabrik-chat-x", account_id: "acc-2" }));
  await assert.rejects(s.go(), { message: "fabrik's Cloudflare sign-in is olive@owner.example, with the Cloudflare account Olive's Account (acc-1), but this fabrik's pages are on the Cloudflare account acc-2. fabrik put nothing up. "
    + `To sign fabrik in to Cloudflare as a person on acc-2, delete the folder ${join(wranglerHome(s.home), ".wrangler")}, then run this command again in a terminal, and sign in in the browser.` });
  assert.ok(!s.log().some(x => x.args[0] === "pages"), "nothing is put up");
  assert.ok(!existsSync(accountsFile(s.home)), "no account is saved");
  writeFileSync(join(s.dir, "wrangler-state.json"), JSON.stringify({ ...s.st(), accounts: [{ id: "acc-1", name: "Olive's Account" }, { id: "acc-2", name: "Olive's Business" }] }));
  await s.go();
  assert.deepEqual(s.asked, []);
  assert.deepEqual(JSON.parse(readFileSync(accountsFile(s.home), "utf8")), { [REF]: { id: "acc-2", name: "Olive's Business" } });
  assert.ok(s.log().filter(x => x.args[0] === "pages").every(x => x.account === "acc-2"), JSON.stringify(s.log()));
});

const SETUP = join(import.meta.dirname, "..", "..", "..", "setup");

test("build.mjs sign-in writes the brand and the product's name into fabrik.js: fabrik by default, Beagle for beagle, and refuses any other", async t => {
  const { signIn } = await import("../../../setup/build.mjs");
  const dir = mkdtempSync(join(tmpdir(), "fabrik-sign-in-brand-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = "sb_publishable_madeUpKey123";
  signIn({ ref: REF, key, folder: join(dir, "plain") });
  signIn({ ref: REF, key, folder: join(dir, "paw"), brand: "beagle" });
  const read = name => readFileSync(join(dir, name, "prod", "fabrik.js"), "utf8");
  assert.equal(read("plain"), `window.FABRIK = ${JSON.stringify({ url: `https://${REF}.supabase.co`, key, name: "fabrik", brand: "fabrik" })};\n`);
  assert.equal(read("paw"), `window.FABRIK = ${JSON.stringify({ url: `https://${REF}.supabase.co`, key, name: "Beagle", brand: "beagle" })};\n`);
  assert.ok(existsSync(join(dir, "paw", "paw.png")) && existsSync(join(dir, "paw", "brand.js")));
  assert.throws(() => signIn({ ref: REF, key, folder: join(dir, "other"), brand: "acme" }), /acme is not a brand: it is fabrik or beagle\./);
});

async function branded(fabrik) {
  const { runInNewContext } = await import("node:vm");
  const named = [{ textContent: "fabrik" }, { textContent: "fabrik" }];
  const img = { src: "/icon.svg" }, icon = { href: "/icon.svg", type: "image/svg+xml" };
  let loaded = null;
  const document = {
    title: "Sign In to fabrik", documentElement: { dataset: {} },
    querySelector: s => ({ "link[rel=icon]": icon, "header img": img })[s] ?? null,
    querySelectorAll: s => s === "[data-product]" ? named : [],
    addEventListener: (event, run) => { if (event === "DOMContentLoaded") loaded = run; },
  };
  runInNewContext(readFileSync(join(SETUP, "sign-in", "brand.js"), "utf8"), { window: { FABRIK: fabrik }, document });
  loaded();
  return { brand: document.documentElement.dataset.brand, title: document.title, img: img.src, icon: icon.href, named: named.map(n => n.textContent) };
}

test("brand.js gives a Beagle page Beagle's look, name and paw, and any other page fabrik's", async () => {
  assert.deepEqual(await branded({ brand: "beagle" }), { brand: "beagle", title: "Sign In to Beagle", img: "/paw.png", icon: "/paw.png", named: ["Beagle", "Beagle"] });
  for (const fabrik of [{ brand: "fabrik" }, {}, undefined]) {
    assert.deepEqual(await branded(fabrik), { brand: "fabrik", title: "Sign In to fabrik", img: "/icon.svg", icon: "/icon.svg", named: ["fabrik", "fabrik"] });
  }
});

test("sign-in.css holds a token set for each brand, fabrik's near-monochrome and Beagle's cream, navy and gold", () => {
  const css = readFileSync(join(SETUP, "sign-in", "sign-in.css"), "utf8");
  const block = selector => css.slice(css.indexOf(selector), css.indexOf("}", css.indexOf(selector)));
  assert.match(block(':root, :root[data-brand="fabrik"] {'), /--page: #F7F8FA;.*--ink: #141414;.*--btn: #141414;.*--btn-ink: #FFFFFF;.*--serif: 'Inter'/s);
  assert.match(block(':root[data-brand="beagle"] {'), /--page: #F6F1E7;.*--ink: #1B2433;.*--key: #E3A82B;.*--serif: 'Fraunces'/s);
  for (const page of ["index.html", "prod/index.html", "prod/oauth/consent.html"]) {
    const html = readFileSync(join(SETUP, "sign-in", page), "utf8");
    assert.ok(html.indexOf('src="/prod/fabrik.js"') < html.indexOf('src="/brand.js"') && html.indexOf('src="/brand.js"') < html.indexOf("</head>"), page);
  }
});

test("owner setup's page hash changes with the brand, so a brand change puts the page up again", async () => {
  const { pageHash, connectorAddress } = await import("../cli/owner-setup.mjs");
  assert.equal(pageHash(SETUP), pageHash(SETUP, "fabrik"));
  assert.notEqual(pageHash(SETUP, "fabrik"), pageHash(SETUP, "beagle"));
  assert.equal(connectorAddress(REF), `https://mcp.fabrik.tech/${REF}`);
  assert.equal(connectorAddress(REF, "beagle"), `https://mcp.beagle.bot/${REF}`);
});
