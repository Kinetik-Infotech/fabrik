import { createClient } from "/vendor/supabase-js-2.119.0/supabase.mjs";
import { passwordField, wirePassword } from "/password.js";

const { url, key, name } = window.FABRIK;
const linkType = new URLSearchParams(location.hash.slice(1)).get("type") ?? new URLSearchParams(location.search).get("type");
const supabase = createClient(url, key, { auth: { detectSessionInUrl: true, flowType: "implicit" } });
const id = new URLSearchParams(location.search).get("authorization_id");
let clientId = null;
const card = document.querySelector(".card");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const show = (html) => { card.innerHTML = html + `<p id="note" role="status"></p>`; };
const note = (text, refused = false, more = null) => {
  const n = document.querySelector("#note");
  n.textContent = text;
  if (more) n.append(document.createElement("br"), more);
  n.className = refused ? "refused" : "";
};
const busy = (on) => document.querySelectorAll("button").forEach((b) => { b.disabled = on; });

export function claudeHost(address) {
  try {
    const u = new URL(address);
    if (u.protocol === "https:" && ["claude.ai", "claude.com"].includes(u.hostname)) return u.hostname;
    if (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return `this computer (${u.host})`;
  } catch { }
  return null;
}

async function ask() {
  show(`<p>Opening your request…</p>`);
  const { data, error } = await supabase.auth.oauth.getAuthorizationDetails(id);
  if (error) {
    return show(`<h1>This Link Has Expired</h1>
      <p>${esc(name)} could not find this request: ${esc(error.message)}.</p>
      <p>Go back to Claude, and press Connect on the ${esc(name)} connector again.</p>`);
  }
  const { data: { user } } = await supabase.auth.getUser();
  clientId = data.client?.id ?? null;
  const back = data.client ? (data.redirect_uri ?? "") : (data.redirect_url ?? "");
  const host = back && claudeHost(back) && (!data.client || clientId) ? claudeHost(back) : null;
  if (host && !data.client) return location.assign(back);
  const who = `<p class="who">Signed in as ${esc(user?.email)}. <a href="#" id="out">Not you?</a></p>`;
  if (!host) {
    let shown = back || "an address it did not name";
    try { shown = new URL(back).host || back; } catch { }
    show(`<h1>This Is Not Claude</h1>
      <p class="lead">This request would give your access to ${esc(name)} to <strong><code>${esc(shown)}</code></strong>, which is not Claude.</p>
      <p>Press Deny. To connect ${esc(name)}, use Connect on the ${esc(name)} connector in Claude.</p>
      <div class="actions"><button id="deny">Deny</button></div>${who}`);
  } else {
    show(`<h1>Connect Claude to ${esc(name)}</h1>
      <p class="lead">Claude will work in ${esc(name)} as you.</p>
      <ul class="terms">
        <li>It reads and saves only what your own access allows.</li>
        <li>It sends you back to ${esc(host)}.</li>
        <li>You can disconnect it at any time, in Claude's Connectors.</li>
      </ul>
      <div class="actions"><button id="allow">Allow</button><button id="deny" class="quiet">Deny</button></div>${who}`);
    document.querySelector("#allow").onclick = () => decide("approve");
  }
  document.querySelector("#deny").onclick = () => decide("deny");
  document.querySelector("#out").onclick = async (e) => { e.preventDefault(); await supabase.auth.signOut(); signIn(ask); };
}

async function decide(action) {
  busy(true);
  note(action === "approve" ? "Connecting…" : "Cancelling…");
  const call = action === "approve" ? supabase.auth.oauth.approveAuthorization : supabase.auth.oauth.denyAuthorization;
  const { data, error } = await call(id, { skipBrowserRedirect: true });
  if (error) { busy(false); note(`${name} refused: ${error.message}`, true); return; }
  const reply = data?.redirect_url ?? "";
  if (reply && claudeHost(reply)) {
    note(action === "approve" ? "Connected. Taking you back to Claude…" : "Cancelled. Taking you back to Claude…");
    return location.assign(reply);
  }
  if (action !== "approve") return show(`<h1>Request Denied</h1><p>Nothing was given access to ${esc(name)}. You can close this page.</p>`);
  let shown = reply || "an address it did not name";
  try { shown = new URL(reply).host || reply; } catch { }
  const takeBack = async () => {
    let revokeError = { message: "the request named no client" };
    if (clientId) {
      try { ({ error: revokeError } = await supabase.auth.oauth.revokeGrant({ clientId })); }
      catch (err) { revokeError = { message: String(err?.message ?? err) }; }
    }
    if (!revokeError) {
      return show(`<h1>This Is Not Claude</h1>
      <p class="lead">Supabase would have sent your access to ${esc(name)} to <strong><code>${esc(shown)}</code></strong>, which is not Claude. ${esc(name)} took the access back.</p>
      <p>Close this page. To connect ${esc(name)}, use Connect on the ${esc(name)} connector in Claude.</p>`);
    }
    show(`<h1>This Is Not Claude</h1>
      <p class="lead">Supabase gave your access to ${esc(name)} to <strong><code>${esc(shown)}</code></strong>, which is not Claude, and ${esc(name)} could not take it back: ${esc(revokeError.message)}.</p>
      <div class="actions"><button id="revoke">Take It Back</button></div>`);
    document.querySelector("#revoke").onclick = () => { busy(true); takeBack(); };
  };
  await takeBack();
}

async function secondFactor(then) {
  const blocked = (why) => show(`<h1>${esc(name)} Could Not Check Your Sign-In</h1><p>${esc(name)} could not check whether your account needs an authenticator code: ${esc(why)}.</p>
    <p>Reload this page to try again.</p>`);
  const { data: level, error: levelError } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (levelError || !level) return blocked(levelError?.message ?? "no answer");
  if (level.nextLevel !== "aal2" || level.currentLevel === "aal2") return then();
  const { data: factors, error: factorsError } = await supabase.auth.mfa.listFactors();
  if (factorsError || !factors) return blocked(factorsError?.message ?? "no answer");
  const factor = (factors.totp ?? []).find((f) => f.status === "verified");
  if (!factor) return show(`<h1>${esc(name)} Needs an Authenticator App</h1>
    <p>Your account asks for a second factor, and the one it has is not an authenticator app. ${esc(name)} takes only an authenticator app's six-digit code.</p>
    <p>Add an authenticator app to your account, then open this page again from Claude.</p>`);
  show(`<h1>Enter Your Code</h1>
    <p class="lead">Enter the six-digit code from your authenticator app.</p>
    <form novalidate>
      <label>Code <input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label>
      <div class="actions"><button>Continue</button></div>
    </form>`);
  const form = document.querySelector("form");
  form.querySelector("input").focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const code = String(new FormData(form).get("code") ?? "").trim();
    if (!/^[0-9]{6}$/.test(code)) return note("Enter the six digits.", true);
    busy(true);
    note("Checking…");
    const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId: factor.id, code });
    if (error) { busy(false); return note(error.message, true); }
    then();
  };
}

function signIn(then) {
  show(`<h1>Sign In to ${esc(name)}</h1>
    <p class="lead">Use the email and password you chose when you set ${esc(name)} up. This is not your Claude or Supabase login.</p>
    <form novalidate>
      <label>Email <input name="email" type="email" autocomplete="off" required></label>
      ${passwordField("Password", "password", "current-password")}
      <div class="actions"><button>Sign in</button></div>
    </form>`);
  const form = document.querySelector("form");
  wirePassword(form);
  form.querySelector("input").focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const fields = new FormData(form);
    if (!fields.get("email") || !fields.get("password")) return note("Enter your email and password.", true);
    busy(true);
    note("Signing in…");
    const { error } = await supabase.auth.signInWithPassword({ email: fields.get("email"), password: fields.get("password") });
    if (error) {
      busy(false);
      return note(error.message, true, error.code === "invalid_credentials"
        ? `Check that this is the email and password you chose for ${name}, not your Claude or Supabase login. Forgotten it? In your Supabase dashboard, open Authentication, then Users, and send yourself a password recovery.` : null);
    }
    secondFactor(then);
  };
}

function newPassword() {
  show(`<h1>Set Your Password</h1>
    <p class="lead">Choose the password you will sign in to ${esc(name)} with.</p>
    <form novalidate>
      ${passwordField("New password", "password", "new-password", 'minlength="8"')}
      <div class="actions"><button>Save password</button></div>
    </form>`);
  const form = document.querySelector("form");
  wirePassword(form);
  form.querySelector("input").focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const password = String(new FormData(form).get("password") ?? "");
    if (password.length < 8) return note("Use at least eight characters.", true);
    busy(true);
    note("Saving…");
    const { error } = await supabase.auth.updateUser({ password });
    if (error) { busy(false); return note(error.message, true); }
    show(`<h1>Password Saved</h1><p>Sign in to ${esc(name)} with your new password.</p>`);
  };
}

function landing() {
  show(`<h1>Connect ${esc(name)} from Claude</h1>
    <p>This page opens from Claude when you connect the ${esc(name)} connector.</p>
    <p>In Claude, open Settings, then Connectors, and press Connect on ${esc(name)}.</p>`);
}

if (location.pathname.endsWith("/oauth/consent") || location.pathname.endsWith("/oauth/consent.html")) {
  if (!id) landing();
  else if ((await supabase.auth.getSession()).data.session) secondFactor(ask);
  else signIn(ask);
} else {
  const { data: { session } } = await supabase.auth.getSession();
  if (session && ["recovery", "invite", "signup"].includes(linkType)) newPassword();
  else landing();
}
