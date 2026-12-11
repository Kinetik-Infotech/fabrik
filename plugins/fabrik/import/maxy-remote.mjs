#!/usr/bin/env node
// Runs on the computer Maxy runs on, such as a Raspberry Pi, for fabrik import maxy --ssh. It finds the Maxy install in
// the home folder, its Neo4j address and password file and its account, then runs maxy-export.mjs beside it into the
// out folder. It prints only to stderr: fabrik import maxy --ssh reads the export from stdout as one tar stream.
//
//   node maxy-remote.mjs <brand or ""> <account or ""> <out folder>
//
// An install is a folder ~/<brand> holding data/accounts and platform/node_modules/neo4j-driver, with ~/.<brand>/.env
// naming NEO4J_URI. Its Neo4j password is in ~/.<brand>/.neo4j-password, else ~/<brand>/platform/config/.neo4j-password.
// An empty brand or account is chosen when there is only one; with more, it exits 4 and names each one.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const NAME = /^[A-Za-z0-9_-]+$/;
/** The exit code when the brand or account must be named. */
export const CHOOSE = 4;

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };

/** The Neo4j address an install's .env names, or null. */
export function neo4jUri(envText) {
  const m = /^NEO4J_URI=["']?(bolt|neo4j)(\+s|\+ssc)?:\/\/([^"'\s]+)["']?\s*$/m.exec(envText ?? '');
  return m ? `${m[1]}${m[2] ?? ''}://${m[3]}` : null;
}

/** Each Maxy install in the home folder: { brand, uri, passwordFile, accountsDir, driver }. */
export function findInstalls(home) {
  const out = [];
  for (const name of fs.readdirSync(home).sort()) {
    if (!NAME.test(name)) continue;
    const install = path.join(home, name), config = path.join(home, `.${name}`);
    const accountsDir = path.join(install, 'data/accounts'), driver = path.join(install, 'platform/node_modules/neo4j-driver');
    const uri = neo4jUri(readText(path.join(config, '.env')));
    if (!uri || !isDir(accountsDir) || !isDir(driver)) continue;
    const passwordFile = [path.join(config, '.neo4j-password'), path.join(install, 'platform/config/.neo4j-password')].find((f) => fs.existsSync(f)) ?? null;
    out.push({ brand: name, uri, passwordFile, accountsDir, driver });
  }
  return out;
}

/** The accounts of an install: { id, name } for each folder in data/accounts with an account.json. */
export function findAccounts(accountsDir) {
  const out = [];
  for (const id of fs.readdirSync(accountsDir).sort()) {
    if (!NAME.test(id) || !isDir(path.join(accountsDir, id))) continue;
    const text = readText(path.join(accountsDir, id, 'account.json'));
    if (text === null) continue;
    let name = null;
    try { const a = JSON.parse(text); name = typeof a.name === 'string' ? a.name : typeof a.businessName === 'string' ? a.businessName : null; } catch { /* named by id alone */ }
    out.push({ id, name });
  }
  return out;
}

/** Picks the install and account. Returns { install, account } or { problem, code }. */
export function choose(home, brand, account) {
  const installs = findInstalls(home);
  if (!installs.length) return { code: 3, problem: `No Maxy install was found in ${home}.` };
  let install;
  if (brand) {
    install = installs.find((i) => i.brand === brand);
    if (!install) return { code: CHOOSE, problem: `No Maxy install called ${brand}. The installs here are: ${installs.map((i) => i.brand).join(', ')}.` };
  } else if (installs.length > 1) {
    return { code: CHOOSE, problem: `This computer has ${installs.length} Maxy installs. Name one with --brand: ${installs.map((i) => i.brand).join(', ')}.` };
  } else [install] = installs;
  if (!install.passwordFile) return { code: 3, problem: `${install.brand} has no Neo4j password file in ~/.${install.brand} or ${install.brand}/platform/config.` };
  const accounts = findAccounts(install.accountsDir);
  const label = (a) => (a.name ? `${a.id} (${a.name})` : a.id);
  if (account) {
    if (!accounts.some((a) => a.id === account)) return { code: CHOOSE, problem: `${install.brand} has no account ${account}. Its accounts are: ${accounts.map(label).join(', ') || 'none'}.` };
  } else if (accounts.length !== 1) {
    return { code: CHOOSE, problem: accounts.length ? `${install.brand} has ${accounts.length} accounts. Name one with --account: ${accounts.map(label).join(', ')}.` : `${install.brand} has no account.` };
  } else account = accounts[0].id;
  return { install, account };
}

function main() {
  const [brand = '', account = '', outDir] = process.argv.slice(2);
  if (!outDir || (brand && !NAME.test(brand)) || (account && !NAME.test(account))) {
    console.error('usage: node maxy-remote.mjs <brand or ""> <account or ""> <out folder>');
    return 2;
  }
  const picked = choose(os.homedir(), brand, account);
  if (picked.problem) { console.error(picked.problem); return picked.code; }
  const { install } = picked;
  console.error(`Exporting account ${picked.account} from ${install.brand}, Neo4j at ${install.uri}.`);
  const ran = spawnSync(process.execPath, [path.join(here, 'maxy-export.mjs'), install.uri, 'neo4j', install.passwordFile, picked.account, outDir,
    '--labels', path.join(here, 'maxy-labels.json')], {
    // The exporter's lines go to stderr, since stdout carries the export.
    stdio: ['ignore', 2, 2],
    env: { ...process.env, NEO4J_DRIVER: install.driver, MAXY_ACCOUNTS_DIR: install.accountsDir },
  });
  return ran.status ?? 1;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
