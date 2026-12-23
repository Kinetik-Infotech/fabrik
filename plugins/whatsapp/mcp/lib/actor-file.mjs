import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { accountEmail, PROJECT_REF } from "./session.mjs";

export const ACTOR_FILE = ".fabrik-actor.json";
const FIELDS = ["auth_email", "project_ref"];
const OLD_FIELDS = ["auth_email", "project_ref", "upload_folder"];
const LOCAL_FIELDS = ["auth_email", "connector", "project_ref"];
export const LOCAL = "local";
const BRANDS = ["fabrik", "beagle"];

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
  const fields = value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value).filter(k => k !== "brand").sort().join(",") : null;
  if (![FIELDS, OLD_FIELDS, LOCAL_FIELDS].some(one => fields === one.join(","))) return { ok: false, problem: bad };
  if (!PROJECT_REF.test(String(value.project_ref)) || accountEmail(value.auth_email) !== value.auth_email) return { ok: false, problem: bad };
  if (fields === LOCAL_FIELDS.join(",") && value.connector !== LOCAL) return { ok: false, problem: bad };
  if ("brand" in value && !BRANDS.includes(value.brand)) return { ok: false, problem: bad };
  return { ok: true, value: { project_ref: value.project_ref, auth_email: value.auth_email, ...(value.connector === LOCAL ? { connector: LOCAL } : {}),
    ...("brand" in value ? { brand: value.brand } : {}) } };
}

export function readActor(session) {
  if (!session) return null;
  let root;
  try { root = realpathSync.native(session); } catch { return null; }
  const found = readActorFile(root);
  return found?.ok ? { ...found, folder: root } : found;
}

export function actorFolder(session) {
  const actor = readActor(session);
  return actor?.ok ? actor.folder : null;
}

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
