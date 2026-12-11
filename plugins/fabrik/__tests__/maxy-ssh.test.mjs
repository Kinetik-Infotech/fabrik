// fabrik import maxy --ssh, run against a stand-in ssh that runs the command with sh in a made-up home folder, which
// holds a Maxy install whose neo4j-driver is a stand-in holding a small graph.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSshOptions, exportFolder, fetchExport, remoteCommand } from "../cli/lib/maxy-ssh.mjs";
import { choose, findAccounts, neo4jUri } from "../import/maxy-remote.mjs";
import { importCommand } from "../cli/fabrik.mjs";

const unix = process.platform !== "win32";
const tmp = () => mkdtempSync(join(tmpdir(), "maxy-ssh-"));

// A neo4j-driver that answers the exporter's three queries from two nodes and one relationship, and writes where it
// connected and with which password to FAKE_DRIVER_LOG.
const DRIVER = `const fs = require("fs");
const nodes = [
  { id: "4:a:1", labels: ["Person"], props: { accountId: "acc1", name: "Ada Example" } },
  { id: "4:a:2", labels: ["Note"], props: { accountId: "acc1", title: "First note" } },
];
const rels = [{ id: "5:a:1", type: "WROTE", start: "4:a:1", end: "4:a:2", props: {} }];
const rec = o => ({ get: k => o[k] });
exports.int = n => ({ __isInteger__: true, toString: () => String(n) });
exports.auth = { basic: (user, password) => ({ user, password }) };
exports.session = { READ: "READ" };
exports.driver = (uri, auth) => {
  fs.writeFileSync(process.env.FAKE_DRIVER_LOG, JSON.stringify({ uri, ...auth }));
  return { close: async () => {}, session: () => ({ close: async () => {}, run: async (cypher, p) => {
    if (/^MATCH \\(n \\{accountId/.test(cypher)) return { records: nodes.filter(n => n.props.accountId === p.id && n.id > p.after).map(rec) };
    if (/-\\[r\\]->/.test(cypher)) return { records: rels.filter(r => r.id > p.after).map(rec) };
    return { records: [] };
  } }) };
};`;

/** A home folder with one Maxy install, maxy-code, and the accounts named. */
function home(accounts = ["acc1"], { password = "config" } = {}) {
  const h = tmp();
  const install = join(h, "maxy-code"), config = join(h, ".maxy-code");
  mkdirSync(join(install, "platform/node_modules/neo4j-driver"), { recursive: true });
  writeFileSync(join(install, "platform/node_modules/neo4j-driver/index.js"), DRIVER);
  mkdirSync(join(install, "platform/config"), { recursive: true });
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, ".env"), "PORT=19200\nNEO4J_URI=bolt://localhost:7688\n");
  writeFileSync(join(password === "config" ? config : join(install, "platform/config"), ".neo4j-password"), "pw-123\n");
  for (const id of accounts) {
    mkdirSync(join(install, "data/accounts", id, "uploads"), { recursive: true });
    writeFileSync(join(install, "data/accounts", id, "account.json"), JSON.stringify({ name: `Business ${id}` }));
    writeFileSync(join(install, "data/accounts", id, "uploads/brochure.txt"), "A brochure.");
  }
  return h;
}

/** A stand-in ssh: runs the command after the host with sh, in the home folder given, and logs the host. */
function fakeSsh(h) {
  const dir = tmp(), log = join(dir, "ssh.log"), remoteTmp = join(dir, "remote-tmp");
  mkdirSync(remoteTmp);
  const file = join(dir, "ssh");
  writeFileSync(file, `#!${process.execPath}
const { spawnSync } = require("child_process");
const a = process.argv.slice(2), at = a.indexOf("--");
require("fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + "\\n");
const ran = spawnSync("sh", ["-c", a[at + 2]], { stdio: ["inherit", "inherit", require("fs").openSync(${JSON.stringify(join(dir, "stderr.log"))}, "a")], cwd: ${JSON.stringify(h)},
  env: { ...process.env, HOME: ${JSON.stringify(h)}, TMPDIR: ${JSON.stringify(remoteTmp)}, FAKE_DRIVER_LOG: ${JSON.stringify(join(dir, "driver.json"))} } });
process.exit(ran.status ?? 255);
`);
  chmodSync(file, 0o755);
  return { file, log, remoteTmp, driverLog: join(dir, "driver.json"), stderr: join(dir, "stderr.log") };
}

test("the export runs there over one connection and lands in a new folder here, with nothing left there", { skip: !unix }, async () => {
  const h = home(), ssh = fakeSsh(h), folder = join(tmp(), "out");
  const said = [];
  const got = await fetchExport({ host: "pi@raspberrypi.local", folder, ssh: ssh.file, log: l => said.push(l) });
  assert.deepEqual(got, { ok: true, folder });
  const manifest = JSON.parse(readFileSync(join(folder, "manifest.json"), "utf8"));
  assert.equal(manifest.accountId, "acc1");
  assert.equal(manifest.nodes.exported, 2);
  assert.equal(manifest.relationships.exported, 1);
  assert.equal(readFileSync(join(folder, "files/uploads/brochure.txt"), "utf8"), "A brochure.");
  assert.ok(!existsSync(join(folder, "files/account.json")), "account.json stays there");
  assert.deepEqual(JSON.parse(readFileSync(ssh.driverLog, "utf8")), { uri: "bolt://localhost:7688", user: "neo4j", password: "pw-123" });
  assert.deepEqual(readdirSync(ssh.remoteTmp), [], "the folder there is removed");
  assert.match(readFileSync(ssh.stderr, "utf8"), new RegExp(`exported 2 nodes, 1 relationships, 3 files to ${ssh.remoteTmp}/fabrik-maxy\\.`), "the export was made in the folder there");
  const calls = readFileSync(ssh.log, "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.equal(calls.length, 1, "one connection");
  assert.equal(calls[0][calls[0].indexOf("--") + 1], "pi@raspberrypi.local");
  assert.match(said[0], /ssh asks for its password/);
});

test("the password file in platform/config is used when the brand's own folder has none", { skip: !unix }, async () => {
  const h = home(["acc1"], { password: "platform" }), ssh = fakeSsh(h), folder = join(tmp(), "out");
  assert.equal((await fetchExport({ host: "pi", folder, ssh: ssh.file })).ok, true);
  assert.equal(JSON.parse(readFileSync(ssh.driverLog, "utf8")).password, "pw-123");
});

test("with two accounts it names both, asks for --account, and keeps no folder; --account picks one", { skip: !unix }, async () => {
  const h = home(["acc1", "acc2"]), ssh = fakeSsh(h), folder = join(tmp(), "out");
  const got = await fetchExport({ host: "pi", folder, ssh: ssh.file });
  assert.equal(got.ok, false);
  assert.match(got.problem, /--brand or --account/);
  assert.match(readFileSync(ssh.stderr, "utf8"), /Name one with --account: acc1 \(Business acc1\), acc2 \(Business acc2\)/);
  assert.ok(!existsSync(folder));
  assert.deepEqual(choose(h, "", "").problem, "maxy-code has 2 accounts. Name one with --account: acc1 (Business acc1), acc2 (Business acc2).");
  const picked = await fetchExport({ host: "pi", account: "acc1", folder, ssh: ssh.file });
  assert.equal(picked.ok, true);
});

test("a computer with no Maxy install stops there with its own message", { skip: !unix }, async () => {
  const h = tmp(), ssh = fakeSsh(h), folder = join(tmp(), "out");
  const got = await fetchExport({ host: "pi", folder, ssh: ssh.file });
  assert.match(got.problem, /The export on pi stopped \(exit 3\)/);
  assert.match(choose(h, "", "").problem, /No Maxy install was found/);
});

test("ssh that cannot connect is named as such", { skip: !unix }, async () => {
  const dir = tmp(), file = join(dir, "ssh");
  writeFileSync(file, "#!/bin/sh\necho 'ssh: Could not resolve hostname nowhere' >&2\nexit 255\n");
  chmodSync(file, 0o755);
  const got = await fetchExport({ host: "nowhere", folder: join(dir, "out"), ssh: file });
  assert.match(got.problem, /ssh could not reach nowhere/);
  assert.ok(!existsSync(join(dir, "out")));
});

test("ssh that stops before reading what is sent never leaves the import waiting", { skip: !unix, timeout: 20000 }, async () => {
  // A stand-in tar whose archive is larger than any pipe holds, with ssh that exits without reading it.
  const dir = tmp(), ssh = join(dir, "ssh"), tar = join(dir, "tar");
  writeFileSync(ssh, "#!/bin/sh\nexit 255\n");
  writeFileSync(tar, `#!/bin/sh\nif [ "$1" = "-cf" ]; then head -c 2000000 /dev/zero; exit 0; fi\nexec tar "$@"\n`);
  chmodSync(ssh, 0o755); chmodSync(tar, 0o755);
  const got = await fetchExport({ host: "pi", folder: join(dir, "out"), ssh, tar });
  assert.match(got.problem, /ssh could not reach pi/);
});

test("a host that would be read as an ssh option, and a brand or account with other characters, are refused", () => {
  for (const host of ["-oProxyCommand=touch x", "pi@-oProxyCommand", "", "pi; rm -rf ~", "a b"]) assert.ok(checkSshOptions({ host }), host);
  assert.equal(checkSshOptions({ host: "pi@10.0.0.5" }), null);
  assert.equal(checkSshOptions({ host: "my-pi" }), null);
  assert.ok(checkSshOptions({ host: "pi", brand: "../x" }));
  assert.ok(checkSshOptions({ host: "pi", account: "a'b" }));
  // The command quotes each value in single quotes, which a checked value cannot hold.
  assert.match(remoteCommand("maxy-code", "acc1"), / fabrik 'maxy-code' 'acc1'$/);
  assert.ok(!remoteCommand().slice(7, -20).includes("'"), "the script holds no single quote");
});

test("the folder here is named for the computer and the time", () => {
  assert.equal(exportFolder("/w", "pi@raspberrypi.local", new Date("2026-12-11T13:40:05Z")), "/w/maxy-export-raspberrypi.local-20261211-134005");
});

test("an install's .env and account.json are read for the address and names", () => {
  assert.equal(neo4jUri("A=1\nNEO4J_URI=bolt://localhost:7688\n"), "bolt://localhost:7688");
  assert.equal(neo4jUri('NEO4J_URI="neo4j+s://db.example.com:7687"'), "neo4j+s://db.example.com:7687");
  assert.equal(neo4jUri("NEO4J_URI=http://x"), null);
  const d = tmp();
  mkdirSync(join(d, "x1")); writeFileSync(join(d, "x1/account.json"), "{}");
  mkdirSync(join(d, "no-config"));
  assert.deepEqual(findAccounts(d), [{ id: "x1", name: null }]);
});

test("import maxy --ssh needs a sign-in here before it reaches the computer, and --brand needs --ssh", { skip: !unix }, async () => {
  const h = home(), ssh = fakeSsh(h), cwd = tmp(), emptyHome = tmp();
  await assert.rejects(importCommand(["maxy", "--ssh", "pi"], cwd, emptyHome, () => {}, { ssh: ssh.file }), /sign/i);
  assert.ok(!existsSync(ssh.log), "ssh never ran");
  assert.deepEqual(readdirSync(cwd), []);
  const brandAlone = await importCommand(["maxy", "folder", "--brand", "maxy-code"], cwd, emptyHome);
  assert.match(brandAlone.problem, /--brand and --account go with --ssh/);
  const both = await importCommand(["maxy", "folder", "--ssh", "pi"], cwd, emptyHome);
  assert.match(both.problem, /import maxy --ssh <user@computer>/);
});
