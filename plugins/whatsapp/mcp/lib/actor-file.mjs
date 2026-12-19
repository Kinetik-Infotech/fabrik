// fabrik's plugins/fabrik/cli/lib/actor-file.mjs, copied unchanged below this header, since an installed plugin can't import another's files.
// Replace it whole from the fabrik plugin. A test fails while the copy differs.

// The actor file, `.fabrik-actor.json`, in a person's folder: the client's project and the email a session
// opened on that folder signs in with. The folder itself is the agent folder, the one folder the person
// puts files in and the agent uploads from. An actor file written before the agent folder was the only
// folder also names an upload folder, which is ignored. One folder works in one project, as one person.
// It holds no password or token. The sign-in's --folder writes it; the hooks and the fabrik
// command read it. `"connector": "local"`, which the sign-in's --local writes, has the plugin's own relay,
// mcp/relay.mjs, serve fabrik's tools in a session opened on the folder, for a person who can't add the connector.
// `brand`, `fabrik` or `beagle`, is the project's brand as the sign-in or whoami last read it. The desktop app's look
// takes it. A file without it means fabrik.
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { accountEmail, PROJECT_REF } from "./session.mjs";

export const ACTOR_FILE = ".fabrik-actor.json";
const FIELDS = ["auth_email", "project_ref"];
const OLD_FIELDS = ["auth_email", "project_ref", "upload_folder"];
const LOCAL_FIELDS = ["auth_email", "connector", "project_ref"];
/** The one value `connector` takes. */
export const LOCAL = "local";
/** The values `brand` takes. */
const BRANDS = ["fabrik", "beagle"];

/**
 * The actor file in `folder`: `null` when there is none, `{ ok: true, value }` for a valid one, and
 * `{ ok: false, problem }` for one that cannot be used. A broken file is a refusal, never a reason to
 * fall back to the plugin's settings, which name another actor.
 */
export function readActorFile(folder) {
  if (!folder) return null;
  const path = join(folder, ACTOR_FILE);
  let stat;
  try { stat = lstatSync(path); } catch (err) { if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null; return { ok: false, problem: `${path} could not be read: ${err?.message ?? err}` }; }
  if (stat.isSymbolicLink() || !stat.isFile()) return { ok: false, problem: `${path} is not a file. Delete it and sign in again with --folder.` };
  let value;
  try { value = JSON.parse(readFileSync(path, "utf-8")); }
  catch { return { ok: false, problem: `${path} is not JSON. Delete it and sign in again with --folder.` }; }
  const bad = `${path} is not a valid actor file. Delete it and sign in again with --folder.`;
  // brand may sit beside each shape's fields.
  const fields = value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value).filter(k => k !== "brand").sort().join(",") : null;
  if (![FIELDS, OLD_FIELDS, LOCAL_FIELDS].some(one => fields === one.join(","))) return { ok: false, problem: bad };
  if (!PROJECT_REF.test(String(value.project_ref)) || accountEmail(value.auth_email) !== value.auth_email) return { ok: false, problem: bad };
  if (fields === LOCAL_FIELDS.join(",") && value.connector !== LOCAL) return { ok: false, problem: bad };
  if ("brand" in value && !BRANDS.includes(value.brand)) return { ok: false, problem: bad };
  return { ok: true, value: { project_ref: value.project_ref, auth_email: value.auth_email, ...(value.connector === LOCAL ? { connector: LOCAL } : {}),
    ...("brand" in value ? { brand: value.brand } : {}) } };
}

/**
 * The session folder's actor file, with the folder resolved: null when there is none,
 * `{ ok: true, folder, value }` for a valid one, and `{ ok: false, problem }` for one that cannot be used.
 */
export function readActor(session) {
  if (!session) return null;
  let root;
  try { root = realpathSync.native(session); } catch { return null; }
  const found = readActorFile(root);
  return found?.ok ? { ...found, folder: root } : found;
}

/** The session folder's resolved path when it holds a valid actor file, or null. */
export function actorFolder(session) {
  const actor = readActor(session);
  return actor?.ok ? actor.folder : null;
}

/** Writes the actor file into `folder`, replacing one there, through a temporary file renamed into place. With local,
 * it says `"connector": "local"`. Without it, a setting the file there already holds is kept, so signing in again
 * never turns the relay off. With brand `beagle`, it says `"brand": "beagle"`, and with `fabrik` it has no brand, which
 * means fabrik. Without brand, the brand the file there already holds is kept when it names the same project. Any
 * other brand throws. */
export function writeActorFile(folder, { projectRef, email, local = false, brand = undefined }) {
  if (brand !== undefined && !BRANDS.includes(brand)) throw new Error(`${brand} is not a brand. A brand is fabrik or beagle.`);
  const root = realpathSync.native(folder);
  const target = join(root, ACTOR_FILE);
  try { if (lstatSync(target).isSymbolicLink()) throw new Error(`${target} is a link. Delete it and sign in again.`); }
  catch (err) { if (err?.code !== "ENOENT") throw err; }
  const there = readActorFile(root)?.value;
  const kept = local || there?.connector === LOCAL;
  const keptBrand = brand ?? (there?.project_ref === projectRef ? there?.brand : undefined);
  const temporary = join(root, `.${process.pid}.${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx", 0o644);
  try {
    writeFileSync(fd, JSON.stringify({ project_ref: projectRef, auth_email: email, ...(kept ? { connector: LOCAL } : {}),
      ...(keptBrand === "beagle" ? { brand: keptBrand } : {}) }, null, 2) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try { renameSync(temporary, target); }
  catch (err) { rmSync(temporary, { force: true }); throw err; }
  return target;
}
