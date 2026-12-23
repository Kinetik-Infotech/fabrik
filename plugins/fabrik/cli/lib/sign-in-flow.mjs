import { readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { LOCAL, readActorFile, writeActorFile } from "./actor-file.mjs";
import { readProjectBrand } from "./brand.mjs";
import { addLocalFolder, isLocalFolder } from "./local-folders.mjs";
import { accountEmail, callRpc, currentUser, enrolFactor, passwordSignIn, projectUrl, readSession, refFromUrl, removeFactor, setPassword, signInLevel, verifiedFactors, verifyFactor, writeSession, PROJECT_REF } from "./session.mjs";

export const USAGE = "Usage: node sign-in.mjs [--project <ref> --email <email>] [--url <project URL> --key <publishable key>] [--new-password] [--second-factor] [--folder <session folder> [--local]]";
export const OWNER_USAGE = "Usage: node sign-in.mjs --owner --url <project URL> --key <publishable key> --folder <setup folder>";
export const OWNER_CODE_FILE = ".fabrik-owner-code";

function brandFor(url, key, token) {
  return readProjectBrand(async (fn, args) => {
    const out = await callRpc(url, key, token, fn, "fabrik", args);
    if (!out.ok) throw new Error(out.problem);
    return out.body;
  });
}

export function options(args) {
  const out = { project: undefined, email: undefined, url: undefined, key: undefined, newPassword: false, secondFactor: false, folder: undefined, owner: false, local: false };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--new-password") out.newPassword = true;
    else if (args[i] === "--second-factor") out.secondFactor = true;
    else if (args[i] === "--owner") out.owner = true;
    else if (args[i] === "--local") out.local = true;
    else if (args[i] === "--project" && args[i + 1]) out.project = args[++i];
    else if (args[i] === "--email" && args[i + 1]) out.email = args[++i];
    else if (args[i] === "--url" && args[i + 1]) out.url = args[++i];
    else if (args[i] === "--key" && args[i + 1]) out.key = args[++i];
    else if (args[i] === "--folder" && args[i + 1]) out.folder = args[++i];
    else throw new Error(`unknown option ${args[i]}. ${USAGE}`);
  }
  if (out.project !== undefined && !PROJECT_REF.test(out.project)) throw new Error(`${out.project} is not a project reference.`);
  if (out.project !== undefined && out.email === undefined) throw new Error(`--project and --email go together. ${USAGE}`);
  if (out.email !== undefined && !accountEmail(out.email)) throw new Error(`${out.email} is not an email address.`);
  if ((out.url === undefined) !== (out.key === undefined)) throw new Error(`--url and --key go together. ${USAGE}`);
  if (out.url !== undefined && !projectUrl(out.url)) throw new Error(`${out.url} is not a project URL.`);
  if (out.local && out.folder === undefined) throw new Error(`--local goes with --folder. ${USAGE}`);
  if (out.owner && (out.url === undefined || out.folder === undefined || out.project !== undefined || out.email !== undefined || out.newPassword || out.secondFactor || out.local))
    throw new Error(`--owner takes --url, --key and --folder, and no other option. ${OWNER_USAGE}`);
  if (out.folder !== undefined) {
    let folder = false;
    try { folder = statSync(out.folder).isDirectory(); } catch { folder = false; }
    if (!folder) throw new Error(`${out.folder}, given as --folder, is not a folder. Make it first.`);
    out.folder = resolve(out.folder);
  }
  return out;
}

export const FACTOR_NAME = "fabrik";

export async function secondFactor(url, key, session, ask, say, enrol = false) {
  const token = session.body.access_token;
  const user = await currentUser(url, key, token);
  if (!user.ok) throw new Error(`Supabase did not give the account's sign-in methods: ${user.problem}`);
  let [factor] = verifiedFactors(user.body);
  let adding = false;
  if (!factor && !enrol) return session;
  if (factor && enrol) say("This account already has an authenticator app. Type its code to sign in.");
  if (!factor) {
    for (const left of (user.body.factors ?? []).filter(f => f.factor_type === "totp" && f.status !== "verified")) await removeFactor(url, key, token, left.id);
    const started = await enrolFactor(url, key, token, FACTOR_NAME);
    if (!started.ok) throw new Error(`Supabase refused the authenticator app: ${started.problem}`);
    factor = { id: started.body.id };
    adding = true;
    say("Add fabrik to your authenticator app. Scan a QR code made from the address, or type the secret into the app.");
    say(`Secret: ${started.body.totp?.secret}`);
    say(`Address: ${started.body.totp?.uri}`);
  }
  for (;;) {
    const code = (await ask("Code: ")).replace(/\s+/g, "");
    if (!code) {
      if (adding) await removeFactor(url, key, token, factor.id);
      throw new Error(adding ? "no code was typed. The authenticator app was not added." : "no code was typed. Nothing was saved.");
    }
    const verified = await verifyFactor(url, key, token, factor.id, code);
    if (verified.ok) {
      if (adding) say("The authenticator app is added. Each sign-in asks for its code from now on. Sign in again in each of your other folders.");
      return verified;
    }
    say(`Supabase refused the code: ${verified.problem} Type the code your authenticator app shows now, or press Return with nothing typed to stop.`);
  }
}

const AGAIN = "Type the new password again, or press Return with nothing typed to stop.";

async function choosePassword(ask, say, [prompt, again], take = async () => null) {
  for (;;) {
    const password = await ask(prompt, true);
    if (!password) throw new Error("no password was typed. Nothing was changed.");
    if (password !== await ask(again, true)) { say(`The two passwords differ. ${AGAIN}`); continue; }
    const problem = await take(password);
    if (!problem) return password;
    say(`${problem} ${AGAIN}`);
  }
}

export async function signIn({ project, email: given, url: knownUrl, key: knownKey, newPassword, secondFactor: enrol = false, folder, local = false }, ask, say) {
  const saved = project ? readSession(project, accountEmail(given)) : null;
  if (project && !saved) throw new Error(`nothing is saved for ${given} on ${project}. Run without --project to enter the details.`);

  const url = saved?.url ?? projectUrl(knownUrl ?? await ask("Project URL: "));
  if (!url) throw new Error("the project URL starts https:// and comes from the dashboard's Connect button.");
  const ref = project ?? refFromUrl(url) ?? await ask("Project reference: ");
  if (!PROJECT_REF.test(ref)) throw new Error(`${ref} is not a project reference. It is under Project Settings → General.`);
  const key = saved?.publishableKey ?? knownKey ?? await ask("Publishable key: ");
  const email = accountEmail(saved?.email ?? given ?? await ask("Email: "));
  if (!email) throw new Error("that is not an email address.");
  if (saved || given) say(`Signing in to ${ref} as ${email}.`);

  const typed = await ask("Password: ", true);
  let session = await passwordSignIn(url, key, email, typed);
  if (!session.ok) throw new Error(`Supabase refused the sign-in: ${session.problem}`);

  if (newPassword) session = await secondFactor(url, key, session, ask, say);
  if (newPassword) {
    const first = await choosePassword(ask, say, ["New password: ", "New password again: "], async password => {
      if (password === typed) return null;
      const changed = await setPassword(url, key, session.body.access_token, password);
      return changed.ok ? null : `Supabase refused the new password: ${changed.problem}`;
    });
    if (first === typed) say("The new password is the one you have, and stays.");
    else {
      session = await passwordSignIn(url, key, email, first);
      if (!session.ok) throw new Error(`the password changed, but signing in with it failed: ${session.problem}`);
      say("Password changed.");
    }
  }

  const password = session;
  if (signInLevel(session.body.access_token) !== "aal2") session = await secondFactor(url, key, session, ask, say, enrol);
  if (session !== password && session.body.user?.id !== password.body.user?.id) throw new Error("Supabase's answer to the code names another account. Nothing was saved.");

  const signedIn = accountEmail(session.body.user?.email);
  if (signedIn !== email) throw new Error(`Supabase signed in ${session.body.user?.email}, not ${email}. Nothing was saved.`);
  const path = writeSession(ref, email, { projectRef: ref, url, publishableKey: key, email, refreshToken: session.body.refresh_token });
  say(`Signed in as ${email}. Session saved to ${path}.`);
  if (folder !== undefined) {
    const actor = writeActorFile(folder, { projectRef: ref, email, local, brand: await brandFor(url, key, session.body.access_token) });
    if (local) addLocalFolder(folder);
    say(`Actor file saved to ${actor}. A session opened on ${folder} works as ${email}.`);
    if (readActorFile(folder)?.value?.connector === LOCAL && isLocalFolder(folder))
      say(`fabrik's local connector is on in ${folder}: a Code session opened there reaches fabrik through the fabrik plugin, with no connector in Claude's Settings.`);
  } else {
    say(`Set auth_email to ${email} in the fabrik plugin's settings, or sign in again with --folder to work as ${email} in one folder.`);
  }
  return path;
}

export async function ownerSignIn({ url: knownUrl, key, folder, inSetup = false, offered = null }, ask, say) {
  const url = projectUrl(knownUrl);
  const codeFile = join(folder, OWNER_CODE_FILE);
  let code;
  try { code = readFileSync(codeFile, "utf-8").trim(); } catch { code = ""; }
  if (!code) throw new Error(`${folder} holds no sign-in code. Run node fabrik.mjs setup --owner --folder "${folder}" to carry on with setup.`);
  const ref = refFromUrl(url) ?? await ask("Project reference: ");
  if (!PROJECT_REF.test(ref)) throw new Error(`${ref} is not a project reference.`);
  say("Choose your own sign-in to your fabrik. Your password goes only to your own Supabase project.");
  const name = (await ask("Your name: ")).trim();
  if (!name) throw new Error("your name is needed. Nothing was changed.");
  const typed = (await ask(offered ? `Your email (Enter for ${offered}): ` : "Your email: ")).trim();
  const email = accountEmail(typed || offered || "");
  if (!email) throw new Error("that is not an email address. Nothing was changed.");
  const password = await choosePassword(ask, say, ["Choose a password: ", "The password again: "]);

  let made;
  try {
    const response = await fetch(`${url}/functions/v1/fabrik-setup/owner`, {
      method: "POST", headers: { apikey: key, "Content-Type": "application/json" }, body: JSON.stringify({ code, name, email, password }),
    });
    made = await response.json().catch(() => ({ ok: false, problem: `the project answered HTTP ${response.status}` }));
  } catch (err) {
    throw new Error(`the project could not be reached: ${err?.cause?.code ?? err?.message ?? err}`);
  }
  if (!made?.ok) throw new Error(made?.problem ?? "the project refused the sign-in.");

  const session = await passwordSignIn(url, key, email, password);
  if (!session.ok) throw new Error(`your sign-in was made, but signing in with it failed: ${session.problem}`);
  if (accountEmail(session.body.user?.email) !== email) throw new Error(`Supabase signed in ${session.body.user?.email}, not ${email}. Nothing was saved.`);
  writeSession(ref, email, { projectRef: ref, url, publishableKey: key, email, refreshToken: session.body.refresh_token });
  writeActorFile(folder, { projectRef: ref, email, brand: await brandFor(url, key, session.body.access_token) });
  rmSync(codeFile, { force: true });
  say(inSetup ? `Signed in as ${email}.` : `Signed in as ${email}. Run node fabrik.mjs setup --owner --folder "${folder}" to finish setup.`);
  return email;
}
