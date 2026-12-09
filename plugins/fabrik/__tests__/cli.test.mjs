// The fabrik command at a terminal, as a person runs it, against a local stand-in for Supabase's Auth
// and REST endpoints. Its drawing runs the fabrik plugin's own scripts, with Python 3.
// Run with: node scripts/test.mjs plugins/fabrik/__tests__/cli.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FABRIK = fileURLToPath(new URL("../cli/fabrik.mjs", import.meta.url));
const PROGRESS = fileURLToPath(new URL("./progress.json", import.meta.url));
const REF = "abcdefghijklmnopqrst";
const OTHER = "tsrqponmlkjihgfedcba";
const KEY = "sb_publishable_test";
const USER = { id: "0b6c1f5e-0000-4000-8000-000000000001", email: "person@example.com" };

/** A stand-in for one project's Auth and REST endpoints. fabrik's refusals come back as PostgREST gives them. answers
 * gives a fabrik function's answer by its name, as a value or as a function of the call's arguments. */
async function supabase(answers = {}) {
  const state = { calls: [], n: 0, refresh: new Set([`rt-${REF}`, `rt-${OTHER}`]), access: new Set() };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const json = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf-8")) : {};
    const url = new URL(req.url, "http://x");
    state.calls.push({ path: url.pathname, profile: req.headers["content-profile"], body: json });
    const send = (status, value) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.headers.apikey !== KEY) return send(401, { message: "No API key found in request" });
    if (url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "refresh_token") {
      if (!state.refresh.delete(json.refresh_token)) return send(400, { msg: "Invalid Refresh Token: Refresh Token Not Found" });
      state.n += 1;
      state.refresh.add(`rt-${state.n}`);
      state.access.add(`at-${state.n}`);
      return send(200, { access_token: `at-${state.n}`, refresh_token: `rt-${state.n}`, expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: USER });
    }
    if (!state.access.has(req.headers.authorization?.replace(/^Bearer /, ""))) return send(403, { msg: "invalid JWT" });
    if (url.pathname === "/rest/v1/rpc/fabrik_set_state") return send(400, { code: "42501", message: "No grant of yours covers edit, start on activity records in Project Riverside." });
    // fabrik answers a refusal it has logged as change_refused, in place of raising it.
    if (url.pathname === "/rest/v1/rpc/fabrik_add_scope") return send(200, { refused: true, problem: "Only an administrator adds a scope" });
    const answer = answers[url.pathname.replace("/rest/v1/rpc/", "")];
    if (answer !== undefined) return send(200, typeof answer === "function" ? answer(json) : answer);
    if (url.pathname.startsWith("/rest/v1/rpc/fabrik_")) return send(200, { received: json });
    return send(404, { code: "PGRST202", message: `Could not find the function ${url.pathname}` });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.close = () => new Promise(done => server.close(done));
  return state;
}

/** A private home with a saved sign-in for each project given, and a working folder. */
function person(project, refs = [REF]) {
  const home = mkdtempSync(join(tmpdir(), "fabrik-cli-home-"));
  for (const ref of refs) {
    const folder = join(home, ".config", "supabase-auth", ref);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const file = join(folder, `${USER.email}.json`);
    writeFileSync(file, JSON.stringify({ version: 1, projectRef: ref, url: project.url, publishableKey: KEY, email: USER.email, refreshToken: `rt-${ref}` }));
    chmodSync(file, 0o600);
  }
  // The working folder by its real path, as the command sees it.
  const work = realpathSync(mkdtempSync(join(tmpdir(), "fabrik-cli-work-")));
  return { home, work };
}

/** Runs the command as a person types it, in the working folder. */
async function fabrik({ home, work }, args, env = {}) {
  const child = spawn(process.execPath, [FABRIK, ...args], { cwd: work, env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, ...env } });
  let out = "", err = "";
  child.stdout.on("data", chunk => { out += chunk; });
  child.stderr.on("data", chunk => { err += chunk; });
  const code = await new Promise(done => child.on("close", done));
  return { code, out, err };
}

test("with no name, the command prints its usage and every tool's name", async () => {
  const ran = await fabrik({ home: tmpdir(), work: tmpdir() }, []);
  assert.equal(ran.code, 0);
  assert.match(ran.out, /^Usage: node fabrik\.mjs/);
  for (const tool of ["whoami", "upload_file", "download_file", "draw_board", "draw_graph", "draw_reference", "draw_sop", "print_pdf"]) assert.match(ran.out, new RegExp(tool));
});

test("a fabrik function is called in the fabrik schema, with objects, lists and true as JSON, and numbers and words as text", async () => {
  const project = await supabase();
  try {
    const me = person(project);
    writeFileSync(join(me.work, "fields.json"), JSON.stringify({ description: "From a file" }));
    const ran = await fabrik(me, ["fabrik_change_record", "p_record=Map the order intake", "p_fields=@fields.json", "p_preview=true", "p_reason=Started", "p_limit=5"]);
    assert.equal(ran.code, 0, ran.err);
    assert.deepEqual(JSON.parse(ran.out), { received: { p_record: "Map the order intake", p_fields: { description: "From a file" }, p_preview: true, p_reason: "Started", p_limit: "5" } });
    const call = project.calls.find(one => one.path === "/rest/v1/rpc/fabrik_change_record");
    assert.equal(call.profile, "fabrik");
  } finally { await project.close(); }
});

test("an object's fields may be given one at a time, and a list one item at a time", async () => {
  const project = await supabase();
  try {
    const me = person(project);
    const ran = await fabrik(me, ["fabrik_add_record", "p_scope=general", "p_fields.description=Two words", "p_fields.index=1.2", "progress_files=a.json", "progress_files=b.json"]);
    assert.equal(ran.code, 0, ran.err);
    assert.deepEqual(JSON.parse(ran.out).received, { p_scope: "general", p_fields: { description: "Two words", index: "1.2" }, progress_files: ["a.json", "b.json"] });
    const twice = await fabrik(me, ["fabrik_add_record", "p_scope=general", "p_scope=other"]);
    assert.equal(twice.code, 2);
    assert.match(twice.err, /p_scope is given twice/);
  } finally { await project.close(); }
});

test("a fabrik function's arguments are sent as typed, so a bucket path stays a bucket path", async () => {
  const project = await supabase();
  try {
    const me = person(project);
    const ran = await fabrik(me, ["fabrik_purge_check", "body.bucket=finance", "body.file=reports/q3.pdf", "file=q3.pdf"]);
    assert.equal(ran.code, 0, ran.err);
    assert.deepEqual(JSON.parse(ran.out).received, { body: { bucket: "finance", file: "reports/q3.pdf" }, file: "q3.pdf" });
  } finally { await project.close(); }
});

test("a function's p_file is a Storage path, by rpc and by name, while result_file is written in the working folder", async () => {
  const project = await supabase();
  try {
    const me = person(project);
    const path = "general/substack/1.html";
    const byRpc = await fabrik(me, ["rpc", "function=fabrik_tag_file", `args.p_file=${path}`, "args.p_terms=[\"Health\"]", "result_file=tagged.json"]);
    assert.equal(byRpc.code, 0, byRpc.err);
    assert.deepEqual(JSON.parse(readFileSync(join(me.work, "tagged.json"), "utf-8")), { received: { p_file: path, p_terms: ["Health"] } });
    const byName = await fabrik(me, ["fabrik_get_file_parts", `p_file=${path}`]);
    assert.equal(byName.code, 0, byName.err);
    assert.deepEqual(JSON.parse(byName.out), { received: { p_file: path } });
  } finally { await project.close(); }
});

test("a result file is written in the working folder, named without its folder", async () => {
  const project = await supabase();
  try {
    const me = person(project);
    const ran = await fabrik(me, ["fabrik_get_progress", "p_scope_id=00000000-0000-4000-8000-000000000001", "result_file=progress.json"]);
    assert.equal(ran.code, 0, ran.err);
    assert.deepEqual(JSON.parse(readFileSync(join(me.work, "progress.json"), "utf-8")), { received: { p_scope_id: "00000000-0000-4000-8000-000000000001" } });
    assert.equal(project.calls.find(one => one.path === "/rest/v1/rpc/fabrik_get_progress").body.result_file, undefined);
  } finally { await project.close(); }
});

test("fabrik's refusal is printed as fabrik gives it, and the command exits 1", async () => {
  const project = await supabase();
  try {
    const ran = await fabrik(person(project), ["fabrik_set_state", "p_record=Map the order intake", "p_state=in_progress", "p_reason=Started"]);
    assert.equal(ran.code, 1);
    assert.equal(ran.err.trim(), "No grant of yours covers edit, start on activity records in Project Riverside.");
    assert.equal(ran.out, "");
  } finally { await project.close(); }
});

test("a refusal fabrik answers, and logs as change_refused, is printed as its problem sentence, and the command exits 1", async () => {
  const project = await supabase();
  try {
    const ran = await fabrik(person(project), ["fabrik_add_scope", "p_code=lettings", "p_display_name=Lettings", "p_description=Lettings work", "p_reason=New team"]);
    assert.equal(ran.code, 1);
    assert.equal(ran.err.trim(), "Only an administrator adds a scope");
    assert.equal(ran.out, "");
  } finally { await project.close(); }
});

test("with two sign-ins saved, the command names both, and the plugin's settings choose one", async () => {
  const project = await supabase();
  try {
    const me = person(project, [REF, OTHER]);
    const refused = await fabrik(me, ["whoami"]);
    assert.equal(refused.code, 1);
    assert.match(refused.err, new RegExp(`--project ${REF} --email ${USER.email}`));
    assert.match(refused.err, new RegExp(`--project ${OTHER} --email ${USER.email}`));
    const chosen = await fabrik(me, ["fabrik_get_actor"], { SUPABASE_PROJECT_REF: OTHER, SUPABASE_AUTH_EMAIL: USER.email });
    assert.equal(chosen.code, 0, chosen.err);
    const named = await fabrik(me, ["--project", REF, "--email", USER.email, "fabrik_get_actor"]);
    assert.equal(named.code, 0, named.err);
  } finally { await project.close(); }
});

test("with no sign-in saved, the command gives the sign-in command and no instruction meant for an agent", async () => {
  const home = mkdtempSync(join(tmpdir(), "fabrik-cli-home-"));
  const ran = await fabrik({ home, work: home }, ["fabrik_get_actor"]);
  assert.equal(ran.code, 1);
  // The path is quoted for the shell, so a folder with a space in its name still runs.
  assert.match(ran.err, /Sign in with: node ["'].*fabrik\.mjs["'] sign-in\n$/);
  // The folder's path is left out, since a checkout's folder name may hold any word.
  assert.doesNotMatch(ran.err.replace(/node ["'].*["'] sign-in/, ""), /chat/);
});

test("an unknown name, or an argument without a value, is refused", async () => {
  const home = mkdtempSync(join(tmpdir(), "fabrik-cli-home-"));
  const unknown = await fabrik({ home, work: home }, ["get_scopes"]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /get_scopes is not a fabrik function or a tool/);
  const bare = await fabrik({ home, work: home }, ["fabrik_get_actor", "p_limit"]);
  assert.equal(bare.code, 2);
  assert.match(bare.err, /p_limit is not <argument>=<value>/);
});

test("a board is drawn from a progress file named without its folder", async () => {
  const work = mkdtempSync(join(tmpdir(), "fabrik-cli-work-"));
  copyFileSync(PROGRESS, join(work, "progress.json"));
  const ran = await fabrik({ home: work, work }, ["draw_board", "progress_files=progress.json", "page_file=board.html", "purpose=Check the board"]);
  if (ran.code !== 0 && /Python 3 is not on this computer/.test(ran.err)) return;
  assert.equal(ran.code, 0, ran.err);
  assert.equal(JSON.parse(ran.out).ok, undefined);
  assert.ok(existsSync(join(work, "board.html")));
  assert.ok(existsSync(join(work, "board.outline.md")));
  assert.match(readFileSync(join(work, "board.html"), "utf-8"), /Check the board/);
});

// ---- The business's brand dresses printed pages ----

const BRAND = JSON.parse(readFileSync(new URL("./widgets/brand-record.json", import.meta.url), "utf-8"));
const GENERAL = BRAND.scope_id;
/** fabrik's answers for a person who may read General, holding the Brand record given, or none. A newer model whose
 * title also holds the word Brand comes first, as fabrik_find_records gives it. */
function brandAnswers(record = BRAND) {
  const draft = { record_id: "5a7e1c2d-0000-4000-8000-00000000b002", kind: "model", scope_id: GENERAL, title: "Brand refresh ideas", version_number: 1, change_no: 12 };
  return {
    fabrik_get_scopes: { items: [{ scope_id: "3f9c2a1e-0000-4000-8000-0000000000bb", code: "clients", display_name: "Clients" }, { scope_id: GENERAL, code: "general", display_name: "General" }], next_cursor: null },
    fabrik_find_records: args => ({ cutoff: 12, next_cursor: null,
      items: args.p_kind === "model" && args.p_scope_id === GENERAL && /\bbrand\b/i.test(args.p_title ?? "") ? [draft, ...(record ? [{ ...record, change_no: 9 }] : [])] : [] }),
    fabrik_show_record: args => args.p_record === record?.record_id ? record : { ...draft, payload: {}, links: [] },
  };
}
/** The fabrik functions the command called, each with its arguments. */
const rpcCalls = project => project.calls.filter(c => c.path.startsWith("/rest/v1/rpc/")).map(c => [c.path.slice("/rest/v1/rpc/".length), c.body]);
const brandRecord = attributes => ({ ...BRAND, payload: { ...BRAND.payload, graph: { ...BRAND.payload.graph, nodes: [{ ...BRAND.payload.graph.nodes[0], attributes }] } } });

test("a brand value that is not a colour, a font name or a picture's data address is left out", async () => {
  const { logo, palette } = BRAND.payload.graph.nodes[0].attributes;
  const { brandOf } = await import("../cli/lib/brand.mjs");
  const bad = brandOf(brandRecord({ logo: { ...logo, data_address: "javascript:alert(1)" } }));
  assert.equal(bad, null, "a brand with nothing usable is no brand");
  const svg = brandOf(brandRecord({ palette, logo: { ...logo, data_address: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" } }));
  assert.equal(svg.logo, null, "a logo is a PNG, JPEG, GIF or WebP picture");
});

/** Python 3, as the fabrik tools find it, or null. */
const pythonFound = () => [["python3"], ["python"], ["py", "-3"]].some(one => spawnSync(one[0], [...one.slice(1), "-c", "import sys"]).status === 0);

test("a printed report, glossary and deck take the brand's palette, fonts and logo, and with no brand stay plain", async () => {
  if (!pythonFound()) return;
  const project = await supabase(brandAnswers());
  try {
    const me = person(project);
    const plain = realpathSync(mkdtempSync(join(tmpdir(), "fabrik-cli-work-")));
    for (const work of [me.work, plain]) {
      writeFileSync(join(work, "report.md"), "# Harbour works\n\nThe cranes are done.\n");
      writeFileSync(join(work, "glossary.json"), JSON.stringify({ part: "glossary", rows: [] }));
      writeFileSync(join(work, "deck.html"), '<!doctype html><html><head><title>Deck</title></head><body><section class="slide title"><h1>Harbour works</h1></section>' +
        '<section class="slide"><h2>Done</h2><footer class="band"><span>2026</span></footer></section></body></html>');
    }
    const report = ["report_page", "markdown_file=report.md", "page_file=report.html", "prepared_for=Sam", "prepared_by=fabrik", "read_at=18 November 2026", "project_owner=Sam"];
    const runAll = async who => ({
      report: JSON.parse((await fabrik(who, report)).out),
      glossary: JSON.parse((await fabrik(who, ["draw_reference", "reference_file=glossary.json", "page_file=glossary.html"])).out),
      deck: JSON.parse((await fabrik(who, ["embed_pictures", "page_file=deck.html", "new_file=deck-print.html", "style=deck"])).out),
    });
    const branded = await runAll(me), bare = await runAll({ home: plain, work: plain });
    for (const [name, r] of Object.entries(branded)) assert.equal(r.look, "brand", `${name}: ${JSON.stringify(r)}`);
    for (const [name, r] of Object.entries(bare)) assert.equal(r.look, "plain", `${name}: ${JSON.stringify(r)}`);
    const page = (work, file) => readFileSync(join(work, file), "utf-8");
    const LOGO = /<img class="brand-logo" alt="Smith Joinery" src="data:image\/png;base64,/;
    for (const file of ["report.html", "glossary.html", "deck-print.html"]) {
      const html = page(me.work, file);
      // A printed page is paper: the brand's light palette, whole.
      for (const token of ["--ink: #1d2a22", "--paper: #fbfaf6", "--muted: #5b6660", "--rule: #d9d6cc", "--accent: #3fa66b", "--accent-text: #1f6b41"]) assert.ok(html.includes(token), `${file} lacks ${token}`);
      assert.match(html, /--heading-font: "Fraunces", "Georgia", serif;/, file);
      assert.match(html, /--body-font: "Inter", "Helvetica Neue", "Arial", sans-serif;/, file);
      assert.match(html, LOGO, file);
      assert.doesNotMatch(html, /#5cc78a/, `${file} holds a dark value`);
      const without = page(plain, file);
      assert.doesNotMatch(without, /brand-logo"|#3fa66b|Fraunces/, file);
    }
    assert.match(page(me.work, "deck-print.html"), /<section class="slide title">\n?<img class="brand-logo"[^>]*>\n?<h1>/);
    assert.match(page(me.work, "deck-print.html"), /<footer class="band"><img class="brand-logo"[^>]*><span>2026<\/span>/);
  } finally { await project.close(); }
});

test("in a Beagle project with no Brand record, a report, glossary and deck take Beagle's look, name and paw", async () => {
  if (!pythonFound()) return;
  const project = await supabase({ ...brandAnswers(null), fabrik_brand: { brand: "beagle" } });
  try {
    const me = person(project);
    writeFileSync(join(me.work, "report.md"), "# Harbour works\n\nThe cranes are done.\n");
    writeFileSync(join(me.work, "glossary.json"), JSON.stringify({ part: "glossary", rows: [] }));
    writeFileSync(join(me.work, "deck.html"), '<!doctype html><html><head><title>Deck</title></head><body><section class="slide"><footer class="band"><span>2026</span></footer></section></body></html>');
    const report = JSON.parse((await fabrik(me, ["report_page", "markdown_file=report.md", "page_file=report.html", "prepared_for=Sam", "prepared_by=Ana", "read_at=18 November 2026", "project_owner=Sam"])).out);
    const glossary = JSON.parse((await fabrik(me, ["draw_reference", "reference_file=glossary.json", "page_file=glossary.html"])).out);
    const deck = JSON.parse((await fabrik(me, ["embed_pictures", "page_file=deck.html", "new_file=deck-print.html", "style=deck"])).out);
    for (const r of [report, glossary, deck]) assert.equal(r.look, "plain", JSON.stringify(r));
    assert.ok(rpcCalls(project).some(([fn]) => fn === "fabrik_brand"), "the project's brand is read");
    const { BRANDS } = await import("../cli/lib/brand.mjs");
    const page = file => readFileSync(join(me.work, file), "utf-8");
    for (const file of ["report.html", "glossary.html", "deck-print.html"]) assert.ok(page(file).includes("--paper: #f6f1e7;"), `${file} takes Beagle's cream`);
    assert.match(page("report.html"), /<strong>Read from Beagle:<\/strong>/);
    assert.ok(page("report.html").includes(`main::after { background-image: url("${BRANDS.beagle.mark}"); }`));
    assert.match(page("glossary.html"), /Printed from Beagle on /);
    assert.ok(page("deck-print.html").includes(`<img class="fabrik-mark" alt="Beagle" src="${BRANDS.beagle.mark}"></footer>`));
  } finally { await project.close(); }
});

test("the page's picture is taken with the browser kept off the macOS keychain", () => {
  const work = mkdtempSync(join(tmpdir(), "fabrik-cli-work-"));
  const check = fileURLToPath(new URL("../pages/board/", import.meta.url));
  const script = [
    "import json, sys",
    `sys.path.insert(0, ${JSON.stringify(check)})`,
    "import page_check",
    "page_check.browser = lambda: 'browser'",
    "class Started:",
    "    returncode = 0",
    "    def __init__(self, args, **kw): print(json.dumps(args))",
    "    def wait(self, timeout=None): return 0",
    "    def poll(self): return 0",
    "page_check.subprocess.Popen = Started",
    `page_check.picture(${JSON.stringify(join(work, "board.html"))}, 800)`,
  ].join("\n");
  // python3 on Windows can be the Store's shortcut, which runs nothing; the fabrik tools try the same three.
  const python = [["python3"], ["python"], ["py", "-3"]].find(one => spawnSync(one[0], [...one.slice(1), "-c", "import sys"]).status === 0);
  if (!python) return;
  const ran = spawnSync(python[0], [...python.slice(1), "-c", script], { encoding: "utf-8" });
  assert.equal(ran.status, 0, ran.stderr);
  const args = JSON.parse(ran.stdout);
  assert.ok(args.includes("--use-mock-keychain"), args.join(" "));
  assert.ok(args.includes("--password-store=basic"), args.join(" "));
  assert.ok(args.includes("--disable-features=MacAppCodeSignClone"), args.join(" "));
});

test("sign-in in a folder already signed in signs in again as that folder's person, in its project and folder, and an older actor file's upload folder is ignored", async () => {
  const { signInArgs } = await import("../cli/fabrik.mjs");
  const { ACTOR_FILE } = await import("../cli/lib/actor-file.mjs");
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "fabrik-cli-folder-")));
  mkdirSync(join(folder, "uploads"));
  writeFileSync(join(folder, ACTOR_FILE), JSON.stringify({ project_ref: REF, auth_email: USER.email, upload_folder: join(folder, "uploads") }));
  const args = signInArgs(["--new-password", "--url", "https://x.supabase.co", "--key", "k"], "other@example.com", folder);
  assert.deepEqual(args.slice(1), ["--project", REF, "--email", USER.email, "--folder", folder, "--new-password"]);
  // A folder with no actor file signs in as the email given, with the person's own options.
  const plain = realpathSync(mkdtempSync(join(tmpdir(), "fabrik-cli-plain-")));
  assert.deepEqual(signInArgs(["--url", "https://x.supabase.co", "--key", "k"], "a@example.com", plain).slice(1), ["--email", "a@example.com", "--url", "https://x.supabase.co", "--key", "k"]);
  // A broken actor file stops the sign-in rather than signing in as anyone else.
  writeFileSync(join(plain, ACTOR_FILE), "{");
  assert.throws(() => signInArgs([], "a@example.com", plain), /is not JSON/);
});

/** Python's pty module gives the sign-in a real terminal, which Node cannot open on its own. */
const PTY = `
import os, pty, sys, time, select
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[2], sys.argv[2:])
out = b""
def pump(until, timeout):
    global out
    start, end = len(out), time.time() + timeout
    while time.time() < end:
        if select.select([fd], [], [], 0.1)[0]:
            try: chunk = os.read(fd, 4096)
            except OSError: return
            if not chunk: return
            out += chunk
            if until and until.encode() in out[start:]: return
if sys.argv[1] == "email":
    pump("Email: ", 10)
    os.write(fd, b"person@example.com\\r")
pump("Password: ", 10)
os.write(fd, b"\\x03")
pump(None, 3)
sys.stdout.write(out.decode(errors="replace"))
`;
const python = spawnSync("python3", ["-c", "import pty"]).status === 0;

// A client's project, as the person copies its address and publishable key from the dashboard.
const CLIENT = ["--url", `https://${REF}.supabase.co`, "--key", "sb_publishable_client"];

test("fabrik sign-in, in a real terminal, given the project's address and key, asks only for the email and the password", { skip: process.platform === "win32" || !python }, async () => {
  const home = mkdtempSync(join(tmpdir(), "fabrik-cli-home-"));
  const run = spawnSync("python3", ["-c", PTY, "email", process.execPath, FABRIK, "sign-in", ...CLIENT, "--new-password"], { encoding: "utf-8", env: { PATH: process.env.PATH, HOME: home } });
  // Cancelled at the password, before anything reaches fabrik.
  assert.equal(run.stdout.replace(/\r/g, ""), "Email: person@example.com\nNothing shows as you type or paste. Do it once, then press Enter.\nPassword: Sign-in stopped: cancelled.\n");
});

test("fabrik sign-in takes the email from the fabrik plugin's settings, and asks only for the password", { skip: process.platform === "win32" || !python }, async () => {
  const home = mkdtempSync(join(tmpdir(), "fabrik-cli-home-"));
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ pluginConfigs: { "fabrik@fabrik": { options: { auth_email: "Person@Example.com" } } } }));
  const run = spawnSync("python3", ["-c", PTY, "password", process.execPath, FABRIK, "sign-in", ...CLIENT, "--new-password"], { encoding: "utf-8", env: { PATH: process.env.PATH, HOME: home } });
  assert.equal(run.stdout.replace(/\r/g, ""), `Signing in to ${REF} as person@example.com.\nNothing shows as you type or paste. Do it once, then press Enter.\nPassword: Sign-in stopped: cancelled.\n`);
});

test("an email the person names wins over the settings, and a missing or broken settings file gives none", async () => {
  const { settingsEmail, signInArgs } = await import("../cli/fabrik.mjs");
  const home = mkdtempSync(join(tmpdir(), "fabrik-cli-home-"));
  assert.equal(settingsEmail(home, ""), null);
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", "settings.json"), "{ not json");
  assert.equal(settingsEmail(home, ""), null);
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ pluginConfigs: { "fabrik@fabrik": { options: { auth_email: "a@example.com" } } } }));
  assert.equal(settingsEmail(home, ""), "a@example.com");
  assert.deepEqual(signInArgs(["--email", "b@example.com"], "a@example.com").slice(-2), ["--email", "b@example.com"]);
  assert.equal(signInArgs(["--email", "b@example.com"], "a@example.com").filter(a => a === "--email").length, 1);
});
