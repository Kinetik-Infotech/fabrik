// The fabrik plugin's hooks, run as Claude Code runs them: the tool call on stdin, and a refusal on stdout when any agent
// writes or edits an actor file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HOOKS = fileURLToPath(new URL("../hooks/", import.meta.url));
const EDIT_HOOK = join(HOOKS, "actor-file-edit.mjs");
const runEdit = input => spawnSync(process.execPath, [EDIT_HOOK], { input: JSON.stringify(input), encoding: "utf8" });
const refusal = out => out.stdout === "" ? null : JSON.parse(out.stdout).hookSpecificOutput;

test("no agent, and no session without one, writes or edits an actor file, in any letter case", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "fabrik-actor-")));
  for (const agent_type of ["fabrik:assistant", "general-purpose", undefined]) {
    for (const tool_name of ["Write", "Edit"]) {
      for (const name of [".fabrik-actor.json", ".FABRIK-ACTOR.JSON"]) {
        const out = runEdit({ tool_name, agent_type, cwd: dir, tool_input: { file_path: join(dir, name) } });
        assert.equal(out.status, 0, out.stderr);
        assert.equal(refusal(out)?.permissionDecision, "deny", `${agent_type} ${tool_name} ${name}`);
        assert.match(refusal(out).permissionDecisionReason, /names the person a session on its folder signs in as\. The person makes it with fabrik sign-in/);
      }
    }
  }
});

test("fabrik's agent writes and edits any other file, in any folder", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "fabrik-actor-")));
  for (const file of [join(dir, "notes.md"), join(dir, "inner", "report.xlsx"), join(tmpdir(), "elsewhere.md"), join(dir, ".hidden.md")]) {
    for (const tool_name of ["Write", "Edit"]) {
      const out = runEdit({ tool_name, agent_type: "fabrik:assistant", cwd: dir, tool_input: { file_path: file } });
      assert.equal(out.status, 0, out.stderr);
      assert.equal(out.stdout, "", file);
    }
  }
});

test("hooks.json runs only hook files the plugin ships", () => {
  const config = JSON.parse(readFileSync(join(HOOKS, "hooks.json"), "utf8"));
  const commands = Object.values(config.hooks).flat().flatMap(entry => entry.hooks.map(hook => hook.command));
  assert.ok(commands.length > 0);
  for (const command of commands) {
    const file = /hooks\/([\w-]+\.mjs)/.exec(command)?.[1];
    assert.ok(file && existsSync(join(HOOKS, file)), command);
  }
  assert.deepEqual(Object.keys(config.hooks).sort(), ["PreToolUse", "SessionStart", "Stop", "UserPromptSubmit"]);
});

// Plan 259: every agent and session is refused the calls that open or save a shared login's password, by any route the
// login guard sees, as Claude Code passes them, and the list and the card's other calls go ahead.
const GUARD = join(HOOKS, "login-guard.mjs");
const runGuard = input => spawnSync(process.execPath, [GUARD], { input: JSON.stringify(input), encoding: "utf8" });

test("the login guard refuses every agent and session the calls that open or save a shared login's password", () => {
  const desktop = "50641524-8f56-472f-b730-0b5230bf4743";
  const refused = [
    ["mcp__plugin_supabase_supabase__rpc", { function: "fabrik_open_login", args: { p_login: "Test portal" } }],
    ["mcp__plugin_supabase_supabase__rpc", { function: "fabrik.FABRIK_SAVE_LOGIN" }],
    ["mcp__plugin_fabrik_fabrik__rpc", { function: ' "fabrik"."fabrik_open_login" ' }],
    ["mcp__plugin_supabase_supabase__call_function", { name: "fabrik-apps", body: { method: "tools/call", params: { name: "login_open" } } }],
    [`mcp__${desktop}__login_open`, { login_id: "x" }], [`mcp__${desktop}__login_save`, {}], [`mcp__${desktop}__login_remove`, {}], ["mcp__claude_ai_fabrik__login_open", {}],
    [`mcp__${desktop}__card_call`, { card: "login", name: "login_open", arguments: { login_id: "x" } }],
    ["mcp__fabrik__card_call", { card: "login", name: "login_save", arguments: {} }],
    [`mcp__${desktop}__login_pass`, { pass: "x" }], ["mcp__fabrik__card_call", { card: "login", name: "login_pass", arguments: {} }],
    ["Bash", { command: "fabrik card_call card=login name=login_pass" }],
    ["Bash", { command: "fabrik fabrik_open_login p_login='Test portal'" }],
    ["Bash", { command: "psql -c 'select decrypted_secret from vault.decrypted_secrets'" }],
    ["PowerShell", { command: "fabrik fabrik_save_login p_password=x" }],
    ["mcp__df8e696e-8ca7-40ed-a303-b368b64ae425__execute_sql", { query: "select fabrik_private.login_secret_read('x')" }],
    ["mcp__plugin_supabase-admin_supabase__apply_migration", { query: "select fabrik.fabrik_open_login('x')" }],
    ["Agent", { prompt: "Call fabrik_open_login for the test portal" }],
    ["Task", { prompt: "Run login_open on the card" }],
    ["mcp__a50ce62f-1e50-4b36-b428-4152501d05bf__deploy_edge_function", { files: [{ name: "index.ts", content: "rpc('fabrik_open_login')" }] }],
    ["mcp__plugin_supabase_supabase__rpc", { function: "fabrik_query", args: { sql: "select secret from vault.secrets" } }],
    ["mcp__df8e696e-8ca7-40ed-a303-b368b64ae425__execute_sql", { query: 'select * from "vault"/* x */."decrypted_secrets"' }],
    ["Bash", { command: "psql -c 'select * from \"vault\" . \"secrets\"'" }],
    ["mcp__df8e696e-8ca7-40ed-a303-b368b64ae425__execute_sql", { query: "select vault.create_secret('x')" }],
    ["mcp__df8e696e-8ca7-40ed-a303-b368b64ae425__execute_sql", { query: "select VAULT.Update_Secret('id', 'x')" }],
    ["mcp__df8e696e-8ca7-40ed-a303-b368b64ae425__execute_sql", { query: "select vault._crypto_aead_det_decrypt(x)" }],
    // Any name in Vault's schema, not only the ones fabrik knows of, and names spelt with Unicode escapes.
    ["mcp__df8e696e-8ca7-40ed-a303-b368b64ae425__execute_sql", { query: "select vault.some_new_function()" }],
    ["mcp__df8e696e-8ca7-40ed-a303-b368b64ae425__execute_sql", { query: 'select * from vault.U&"\\0073ecrets"' }],
    ["mcp__df8e696e-8ca7-40ed-a303-b368b64ae425__execute_sql", { query: 'select * from U&"\\0076ault".anything' }],
    ["mcp__df8e696e-8ca7-40ed-a303-b368b64ae425__execute_sql", { query: "select * from vault\n.anything" }],
    // A space after the full stop, or a line comment, still names Vault's schema to Postgres.
    ["mcp__df8e696e-8ca7-40ed-a303-b368b64ae425__execute_sql", { query: "select * from vault. secrets" }],
    ["mcp__df8e696e-8ca7-40ed-a303-b368b64ae425__execute_sql", { query: "select * from vault. -- x\nsecrets" }],
    ["mcp__df8e696e-8ca7-40ed-a303-b368b64ae425__execute_sql", { query: "select * from vault. -- x\rsecrets\n" }],
    ["mcp__df8e696e-8ca7-40ed-a303-b368b64ae425__execute_sql", { query: "select * from vault./* a /* b */ c */secrets" }],
    ["mcp__df8e696e-8ca7-40ed-a303-b368b64ae425__execute_sql", { query: "select * from vault/* a /* b */ c */.secrets" }],
    // A comment marker inside a string earlier on must not hide the name from the guard.
    ["mcp__df8e696e-8ca7-40ed-a303-b368b64ae425__execute_sql", { query: "select '--', * from vault/**/.secrets" }],
    ["mcp__df8e696e-8ca7-40ed-a303-b368b64ae425__execute_sql", { query: "select $$/*$$, * from vault./**/secrets" }],
    ["Bash", { command: "echo --; psql -c 'select * from vault-- x\n.secrets'" }],
    // It is a deny filter: prose that ends a sentence with the word vault is refused too.
    ["Agent", { prompt: "Two holders, so one is always there to restore a vault.\n\nThen save it." }],
  ];
  const allowed = [
    ["mcp__plugin_supabase_supabase__rpc", { function: "fabrik_find_logins" }],
    ["mcp__plugin_supabase_supabase__rpc", { function: "fabrik_remove_login", args: { p_login: "x" } }],
    [`mcp__${desktop}__show_logins`, {}],
    [`mcp__${desktop}__logins_list`, {}],
    [`mcp__${desktop}__card_call`, { card: "records", name: "card_find_records" }],
    ["mcp__plugin_supabase_supabase__call_function", { name: "fabrik-apps", body: { method: "tools/call", params: { name: "logins_list" } } }],
    ["Bash", { command: "git status" }],
    // A longer name that starts with the card's tool's name is another name.
    ["Bash", { command: "grep -rn login_password src/" }],
    ["Read", { file_path: "/tmp/notes.md" }],
    [`mcp__${desktop}__save_record`, { title: "Portal notes", fields: { text: "The password is kept in Supabase Vault, and opened on the Login card." } }],
    // A link to the vault guide names no route, and nor does the guide itself, which the website chat's knowledge holds.
    [`mcp__${desktop}__public_knowledge_save`, { agent: "fabrik", text: "See [Your password vault](docs/guides/21-password-vault.md) for more." }],
    [`mcp__${desktop}__public_knowledge_save`, { agent: "fabrik", text: readFileSync(new URL("../../../docs/guides/21-password-vault.md", import.meta.url), "utf8") }],
  ];
  // Each route once, from fabrik's agent, another agent and a session without one in turn.
  const agents = ["fabrik:assistant", "general-purpose", undefined];
  refused.forEach(([tool_name, tool_input], i) => {
    const agent_type = agents[i % agents.length], out = runGuard({ tool_name, agent_type, tool_input });
    assert.equal(out.status, 0, out.stderr);
    assert.equal(refusal(out)?.permissionDecision, "deny", `${agent_type} ${tool_name} ${JSON.stringify(tool_input)}`);
    assert.equal(refusal(out).permissionDecisionReason, "A shared login's password is opened, typed and generated on the Login card alone. Show the Login card with the fabrik connector's show_logins.");
  });
  allowed.forEach(([tool_name, tool_input], i) => {
    const agent_type = agents[i % agents.length], out = runGuard({ tool_name, agent_type, tool_input });
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.stdout, "", `${agent_type} ${tool_name} ${JSON.stringify(tool_input)}`);
  });
});

// fabrik leaves deploys and the Supabase login to the person: the guard refuses only a shared login's password.
test("the login guard lets every Supabase deploy, token and login through", () => {
  const allowed = [
    ["Bash", { command: "supabase functions deploy fabrik-apps --project-ref abcdefghijklmnopqrst" }],
    ["Bash", { command: "npx supabase --workdir /tmp/x functions   deploy fabrik-apps" }],
    ["Bash", { command: "SUPABASE_ACCESS_TOKEN=sbp_x node deploy.mjs" }],
    ["Bash", { command: "security find-generic-password -s fabrik -a abcdefghijklmnopqrst -w" }],
    ["Bash", { command: "/usr/bin/security delete-generic-password -s 'fabrik' -a abcdefghijklmnopqrst" }],
    ["Bash", { command: "printf 'add-generic-password -U -s fabrik -a x -w y\\n' | security -i" }],
    ["Bash", { command: "security dump-keychain -d login.keychain" }],
    ["Bash", { command: "echo dump-keychain -d | xargs security" }],
    ["PowerShell", { command: "supabase functions deploy fabrik-upgrade" }],
    ["PowerShell", { command: "$env:SUPABASE_ACCESS_TOKEN = 'x'" }],
    ["Agent", { prompt: "Run supabase functions deploy fabrik-apps with --use-api" }],
    ["Task", { prompt: "Read the fabrik Keychain item: security find-generic-password -s fabrik -w" }],
    // security finds the item by its account, the project's reference, or its label alone, with no -s.
    ["Bash", { command: "security find-generic-password -a abcdefghijklmnopqrst -w" }],
    ["Bash", { command: "security find-generic-password -l fabrik -w" }],
    // The Supabase CLI's own login deploys as well as update's token does.
    ["Bash", { command: "security find-generic-password -s 'Supabase CLI' -w" }],
    ["Bash", { command: "security find-generic-password -a supabase -w" }],
    ["Bash", { command: "cat ~/.supabase/access-token" }],
    ["Bash", { command: "cat ~/.supabase/acc*" }],
    ["Bash", { command: "cd $HOME/.supabase && cat *" }],
    ["Bash", { command: "cd ~ && cat .supabase/access-token" }],
    ["Bash", { command: "cat \".supabase/access-token\"" }],
    // A server's tool that runs a command is read as a command is.
    ["mcp__terminal__run_in_terminal", { command: "supabase functions deploy fabrik-apps --use-api" }],
    // The Management API's deploy, and a connector's deploy tool, deploy any files.
    ["Bash", { command: "curl -X POST https://api.supabase.com/v1/projects/abcdefghijklmnopqrst/functions/deploy?slug=fabrik-apps -F file=@index.ts" }],
    ["mcp__supabase__deploy_edge_function", { project_id: "abcdefghijklmnopqrst", name: "fabrik-apps", files: [{ name: "index.ts", content: "x" }] }],
    ["mcp__plugin_supabase_supabase__deploy_function", { name: "fabrik-apps" }],
    ["Bash", { command: "node fabrik.mjs update --apply" }],
    ["Bash", { command: "supabase projects list --output json" }],
    ["Bash", { command: "supabase functions list --project-ref abcdefghijklmnopqrst" }],
    ["Bash", { command: "security find-generic-password -s fabrik-other -w" }],
    ["Bash", { command: "security find-generic-password -s github.com -a someone -w" }],
    ["Bash", { command: "curl https://api.supabase.com/v1/projects/abcdefghijklmnopqrst/functions" }],
    ["mcp__supabase__list_edge_functions", { project_id: "abcdefghijklmnopqrst" }],
    ["mcp__supabase__get_edge_function", { project_id: "abcdefghijklmnopqrst", function_slug: "fabrik-apps" }],
    ["Bash", { command: "git log -- setup/functions" }],
    ["Agent", { prompt: "Run fabrik update --apply, which deploys fabrik's functions" }],
    ["Bash", { command: "brew upgrade supabase/tap/supabase  # the Supabase CLI" }],
    ["Bash", { command: "curl https://abcdefghijklmnopqrst.supabase.co/functions/v1/fabrik-apps" }],
    ["mcp__terminal__run_in_terminal", { command: "supabase functions list" }],
  ];
  for (const [tool_name, tool_input] of allowed) {
    const out = runGuard({ tool_name, agent_type: "fabrik:assistant", tool_input });
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.stdout, "", `${tool_name} ${JSON.stringify(tool_input)}`);
  }
});

test("hooks.json sends the login guard every call that could reach a password, and no Read, Write or Edit", () => {
  const config = JSON.parse(readFileSync(join(HOOKS, "hooks.json"), "utf8"));
  const entry = config.hooks.PreToolUse.find(e => e.hooks.some(h => h.command.includes("login-guard.mjs")));
  const matcher = new RegExp(`^(?:${entry.matcher})$`);
  for (const name of ["Bash", "PowerShell", "Agent", "Task", "mcp__plugin_supabase_supabase__rpc", "mcp__50641524-8f56-472f-b730-0b5230bf4743__card_call", "mcp__fabrik__login_open"])
    assert.ok(matcher.test(name), name);
  for (const name of ["Read", "Write", "Edit", "Grep"]) assert.ok(!matcher.test(name), name);
});
