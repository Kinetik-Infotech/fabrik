import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

const now = () => new Date().toISOString();
export const THROTTLE_MS = 5 * 60 * 1000;
const PAGE = 100;

export function signingKey(algorithm, status) {
  const at = now();
  return { id: randomUUID(), algorithm, status, public_jwk: algorithm === "HS256" ? null : { kty: algorithm === "ES256" ? "EC" : "RSA", alg: algorithm, use: "sig" }, created_at: at, updated_at: at };
}

export function authConfig(fields = {}) {
  return { site_url: "http://localhost:3000", uri_allow_list: "", jwt_exp: 3600, disable_signup: false,
    oauth_server_enabled: false, oauth_server_allow_dynamic_registration: false, oauth_server_authorization_path: null, ...fields };
}

export function organization(slug, name, plan = "free") {
  return { id: randomUUID(), slug, name, plan };
}

export function projectRef() {
  return Array.from({ length: 20 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

export function project(ref, name, organizationSlug, status = "ACTIVE_HEALTHY") {
  return { id: ref, ref, name, organization_slug: organizationSlug, region: "eu-west-2", status, created_at: now() };
}

export function apiKeys() {
  return [
    { id: randomUUID(), name: "anon", type: "legacy", api_key: "eyJmadeup.anon.key" },
    { id: randomUUID(), name: "default", type: "publishable", api_key: "sb_publishable_madeup0000key" },
    { id: randomUUID(), name: "default", type: "secret", api_key: "sb_secret_madeup0000secret1111key" },
  ];
}

export async function startManagementApi({ ref, token, keys = [], legacyImported = false, config = authConfig(), refuse = null, keyChangedAt = null,
  organizations = [organization("acme-homes-org", "Acme Homes")], projects = [], healthyAfter = 3, rows = () => [], pageSize = PAGE, madeAnswer = answer => answer, compute = {} }) {
  const state = { keys, legacyImported, config, refuse, keyChangedAt, organizations, projects, healthyAfter, polls: {}, queries: [], rows, compute,
    functions: [], apiKeys: apiKeys(), postgrest: { db_schema: "public, graphql_public", max_rows: 1000, db_extra_search_path: "public, extensions", db_pool: null,
      db_pool_acquisition_timeout: null, db_pool_max_lifetime: null, db_pool_max_idletime: null }, pageSize };
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const contentType = req.headers["content-type"] ?? "";
    const send = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    let body;
    if (contentType.startsWith("multipart/form-data")) {
      const form = await new Request("http://stand-in/", { method: "POST", headers: { "content-type": contentType }, body: raw }).formData();
      const fields = {};
      const files = [];
      for (const [name, value] of form) {
        if (typeof value === "string") fields[name] = value;
        else files.push({ field: name, name: value.name, text: await value.text() });
      }
      body = { fields, files };
    } else if (raw.length) {
      try { body = JSON.parse(raw.toString("utf-8")); } catch { return send(400, { message: "The body is not JSON." }); }
    }
    calls.push({ method: req.method, path: req.url, authorization: req.headers.authorization, contentType, body });
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { message: "Unauthorized" });
    const url = new URL(req.url, "http://stand-in");
    const projectPath = /^\/v1\/projects\/([a-z]{20})(\/.*)?$/.exec(url.pathname);
    const known = r => r === ref || state.projects.some(p => p.ref === r);
    const r = state.refuse;
    if (r && r.method === req.method && (r.path === url.pathname || (projectPath && r.path === req.url.slice(`/v1/projects/${projectPath[1]}`.length)))) {
      if (r.echo) {
        const whole = JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body: raw.toString("utf-8") });
        if (r.echo === "text") { res.writeHead(r.status, { "content-type": "text/plain" }); return res.end(`Bad request: ${whole}`); }
        return send(r.status, { message: `Bad request: ${whole}` });
      }
      return send(r.status, { message: r.message });
    }

    if (url.pathname === "/v1/profile" && req.method === "GET") return send(200, { gotrue_id: "gotrue-1", primary_email: state.profileEmail ?? "owner@acme.example", username: "owner" });
    if (url.pathname === "/v1/organizations" && req.method === "GET")
      return send(200, state.organizations.map(o => ({ id: o.id, slug: o.slug, name: o.name })));
    const org = /^\/v1\/organizations\/([\w-]+)(\/projects)?$/.exec(url.pathname);
    if (org && req.method === "GET") {
      const found = state.organizations.find(o => o.slug === org[1]);
      if (!found) return send(404, { message: "Organization not found" });
      if (!org[2]) return send(200, { id: found.id, name: found.name, plan: found.plan, opt_in_tags: [], allowed_release_channels: ["ga"] });
      const all = state.projects.filter(p => p.organization_slug === found.slug);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const limit = Math.min(Number(url.searchParams.get("limit") ?? PAGE), state.pageSize);
      const page = all.slice(offset, offset + limit).map(p => ({ ref: p.ref, name: p.name, cloud_provider: "AWS", region: p.region, is_branch: false,
        status: p.status, inserted_at: p.created_at, databases: [] }));
      return send(200, { projects: page, pagination: { count: all.length, limit, offset } });
    }
    if (url.pathname === "/v1/projects" && req.method === "POST") {
      const missing = ["db_pass", "name", "organization_slug"].filter(k => typeof body?.[k] !== "string" || !body[k]);
      if (missing.length) return send(400, { message: `${missing.join(", ")} is required.` });
      const found = state.organizations.find(o => o.slug === body.organization_slug);
      if (!found) return send(404, { message: "Organization not found" });
      const made = project(projectRef(), body.name, found.slug, "COMING_UP");
      made.region = body.region_selection?.code ?? body.region ?? "us-east-1";
      state.projects.push(made);
      return send(201, madeAnswer({ id: made.id, ref: made.ref, organization_id: found.id, organization_slug: found.slug, name: made.name,
        region: made.region, created_at: made.created_at, status: made.status }));
    }

    if (!projectPath || !known(projectPath[1])) return send(404, { message: "Project not found" });
    const thisRef = projectPath[1];
    const path = projectPath[2] ?? "";
    const tail = req.url.slice(`/v1/projects/${thisRef}`.length);

    if (path === "" && req.method === "GET") {
      const p = state.projects.find(x => x.ref === thisRef) ?? project(thisRef, "fabrik", state.organizations[0]?.slug);
      return send(200, { id: p.id, ref: p.ref, organization_slug: p.organization_slug, name: p.name, region: p.region, status: p.status, created_at: p.created_at });
    }
    if (path === "/health" && req.method === "GET") {
      const services = (url.searchParams.get("services") ?? "").split(",").filter(Boolean);
      if (!services.length) return send(400, { message: "services is required." });
      const p = state.projects.find(x => x.ref === thisRef);
      state.polls[thisRef] = (state.polls[thisRef] ?? 0) + 1;
      if (p && p.status === "COMING_UP" && state.polls[thisRef] >= state.healthyAfter) p.status = "ACTIVE_HEALTHY";
      const healthy = !p || p.status === "ACTIVE_HEALTHY";
      return send(200, services.map(name => ({ name, healthy, status: healthy ? "ACTIVE_HEALTHY" : "COMING_UP" })));
    }
    if (path === "/database/query" && req.method === "POST") {
      if (typeof body?.query !== "string") return send(400, { message: "query is required." });
      state.queries.push({ ref: thisRef, query: body.query });
      return send(201, state.rows(body.query));
    }
    if (path === "/functions/deploy" && req.method === "POST") {
      if (!body?.fields || !body.fields.metadata) return send(400, { message: "metadata is required." });
      const metadata = JSON.parse(body.fields.metadata);
      if (!metadata.entrypoint_path) return send(400, { message: "metadata.entrypoint_path is required." });
      const slug = url.searchParams.get("slug") ?? metadata.name;
      const at = Date.now();
      const old = state.functions.find(f => f.ref === thisRef && f.slug === slug);
      const fn = { ref: thisRef, id: old?.id ?? randomUUID(), slug, name: metadata.name ?? slug, status: "ACTIVE", version: (old?.version ?? 0) + 1,
        created_at: old?.created_at ?? at, updated_at: at, verify_jwt: metadata.verify_jwt ?? true, import_map: false,
        entrypoint_path: metadata.entrypoint_path, files: body.files };
      state.functions = state.functions.filter(f => f !== old).concat(fn);
      if (state.failDeployAfterCreate) return send(500, { message: "Internal error after the function was made." });
      const { ref: _r, files: _f, ...shown } = fn;
      return send(201, shown);
    }
    if (path === "/functions" && req.method === "GET")
      return send(200, state.functions.filter(f => f.ref === thisRef).map(({ ref: _r, files: _f, ...shown }) => shown));
    const gone = /^\/functions\/([a-z0-9-]+)$/.exec(path);
    if (gone && req.method === "DELETE") {
      const old = state.functions.find(f => f.ref === thisRef && f.slug === gone[1]);
      if (!old) return send(404, { message: "Function not found" });
      state.functions = state.functions.filter(f => f !== old);
      return send(200, {});
    }
    if (path === "/api-keys" && req.method === "GET") {
      const reveal = url.searchParams.get("reveal") === "true";
      return send(200, state.apiKeys.map(k => k.type === "secret" && !reveal ? { ...k, api_key: `${k.api_key.slice(0, 13)}····` } : k));
    }
    if (path === "/billing/addons" && req.method === "GET") {
      const p = state.projects.find(x => x.ref === thisRef);
      const plan = state.organizations.find(o => o.slug === (p?.organization_slug ?? state.organizations[0]?.slug))?.plan;
      const size = state.compute[thisRef] ?? (plan === "free" ? "ci_nano" : "ci_micro");
      const variant = id => ({ id, name: id.slice(3), price: { description: "", type: "usage", interval: "hourly", amount: 0 } });
      return send(200, { selected_addons: size === "ci_nano" ? [] : [{ type: "compute_instance", variant: variant(size) }],
        available_addons: [{ type: "compute_instance", name: "Compute", variants: ["ci_micro", "ci_small"].map(variant) }] });
    }
    if (path === "/billing/addons" && req.method === "PATCH") {
      if (body?.addon_type !== "compute_instance" || !/^ci_[a-z0-9_]+$/.test(body?.addon_variant ?? "")) return send(400, { message: "addon_type and addon_variant are required." });
      state.compute[thisRef] = body.addon_variant;
      return send(200, {});
    }
    if (path === "/postgrest" && req.method === "GET") return send(200, state.postgrest);
    if (path === "/postgrest" && req.method === "PATCH") { Object.assign(state.postgrest, body); return send(200, state.postgrest); }

    if (thisRef !== ref) return send(404, { message: "Not found" });
    const changed = () => { state.keyChangedAt = Date.now(); };
    const use = key => {
      for (const k of state.keys) if (k.status === "in_use" && k !== key) { k.status = "previously_used"; k.updated_at = now(); }
      key.status = "in_use"; key.updated_at = now();
    };
    if (tail === "/config/auth" && req.method === "GET") return send(200, state.config);
    if (tail === "/config/auth" && req.method === "PATCH") { Object.assign(state.config, body); return send(200, state.config); }
    if (tail === "/config/auth/signing-keys" && req.method === "GET") return send(200, { keys: state.keys });
    if (tail === "/config/auth/signing-keys" && req.method === "POST") {
      const key = signingKey(body.algorithm, "standby");
      state.keys.push(key);
      if (body.status === "in_use") use(key);
      changed();
      return send(201, key);
    }
    if (tail === "/config/auth/signing-keys/legacy" && req.method === "GET") {
      const legacy = state.keys.find(k => k.algorithm === "HS256");
      return state.legacyImported && legacy ? send(200, legacy) : send(404, { message: "Legacy signing key not found" });
    }
    if (tail === "/config/auth/signing-keys/legacy" && req.method === "POST") {
      const key = signingKey("HS256", "standby");
      state.keys.push(key);
      use(key);
      state.legacyImported = true;
      changed();
      return send(201, key);
    }
    const one = /^\/config\/auth\/signing-keys\/([0-9a-f-]{36})$/.exec(tail);
    if (one && req.method === "PATCH") {
      const key = state.keys.find(k => k.id === one[1]);
      if (!key) return send(404, { message: "Signing key not found" });
      if (state.keyChangedAt !== null && Date.now() - state.keyChangedAt < THROTTLE_MS)
        return send(429, { message: "Signing key state changes are throttled. Try again in a few minutes." });
      changed();
      if (body.status === "in_use") use(key); else { key.status = body.status; key.updated_at = now(); }
      return send(200, key);
    }
    send(404, { message: "Not found" });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, state, stop: () => new Promise(resolve => server.close(resolve)) };
}
