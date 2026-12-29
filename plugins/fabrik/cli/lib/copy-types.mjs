import { ident, literals } from "./duckdb.mjs";

const NESTED = /[[(]|JSON/;
const TIME_PARTS = ["dateTime", "date", "timeZone"];

function shapeOf(node) {
  if (node.converted_type === "LIST") return { kind: "list", of: shapeOf(node.children[0]?.children[0] ?? node.children[0]) };
  if (node.converted_type === "MAP") return { kind: "map", of: shapeOf(node.children[0].children[1]) };
  if (node.children.length) return { kind: "struct", fields: Object.fromEntries(node.children.map(c => [c.name, shapeOf(c)])) };
  if (/^NullType/.test(node.logical_type ?? "")) return { kind: "empty" };
  return { kind: node.converted_type === "JSON" || /^JsonType/.test(node.logical_type ?? "") ? "json" : "plain" };
}

function columnShapes(rows) {
  let at = 0;
  const take = () => {
    const row = rows[at++];
    return { ...row, children: Array.from({ length: Number(row.num_children ?? 0) }, take) };
  };
  return shapeOf(take()).fields ?? {};
}

function clash(a, b) {
  if (!a || !b || a.kind === "empty" || b.kind === "empty") return false;
  if (a.kind !== b.kind) return a.kind === "plain" || b.kind === "plain" || (a.kind !== "json" && b.kind !== "json");
  if (a.kind === "struct") return Object.keys(a.fields).some(name => clash(a.fields[name], b.fields[name]));
  return a.of !== undefined && clash(a.of, b.of);
}

const isTime = shape => Object.entries(shape.fields).every(([name, part]) => TIME_PARTS.includes(name) && ["plain", "empty"].includes(part.kind));
const timeText = value => `replace(regexp_replace(${value}::VARCHAR, '\\+00$', 'Z'), ' ', 'T')`;

function asText(column, shapes) {
  const c = ident(column);
  const kinds = new Set(shapes.map(s => s.kind).filter(kind => kind !== "empty"));
  if (kinds.has("json")) return `${c}->>'$'`;
  if (kinds.has("plain")) return `CASE WHEN typeof(${c}) LIKE 'TIMESTAMP%' THEN ${timeText(c)} ELSE ${c}::VARCHAR END`;
  if (!kinds.size) return `${c}::VARCHAR`;
  const structs = shapes.filter(s => s.kind === "struct");
  const times = ["dateTime", "date"].filter(name => structs.some(s => name in s.fields));
  if (kinds.has("struct") && times.length && structs.every(isTime)) return `coalesce(${times.map(name => timeText(`${c}.${ident(name)}`)).join(", ")})`;
  return `to_json(${c})::VARCHAR`;
}

export async function readCopies(db, files) {
  const read = list => `read_parquet(${literals(list)}, union_by_name = true, filename = 'fabrik_file')`;
  const fields = await db.all(`SELECT column_name, column_type FROM (DESCRIBE SELECT * FROM ${read(files)})`);
  const names = fields.map(f => f.column_name);
  const nested = fields.filter(f => NESTED.test(f.column_type)).map(f => f.column_name);
  if (files.length < 2 || !nested.length) return { from: read(files), names };

  const rows = Map.groupBy(await db.all(`SELECT file_name, name, num_children, converted_type, logical_type FROM parquet_schema(${literals(files)})`), r => r.file_name);
  const kinds = [...Map.groupBy(files, file => {
    const shapes = columnShapes(rows.get(file));
    return JSON.stringify(nested.map(name => shapes[name] ?? null));
  })].map(([key, list]) => ({ files: list, shapes: Object.fromEntries(JSON.parse(key).map((shape, i) => [nested[i], shape])) }));
  const mixed = nested.filter(name => kinds.some((a, i) => kinds.slice(i + 1).some(b => clash(a.shapes[name], b.shapes[name]))));
  if (!mixed.length) return { from: read(files), names };

  const groups = [];
  for (const kind of kinds) {
    const group = groups.find(g => g.every(other => !mixed.some(name => clash(kind.shapes[name], other.shapes[name]))));
    if (group) group.push(kind); else groups.push([kind]);
  }
  const parts = groups.map(group => {
    const texts = mixed.map(name => [name, group.map(kind => kind.shapes[name]).filter(Boolean)]).filter(([, shapes]) => shapes.length)
      .map(([name, shapes]) => `${asText(name, shapes)} AS ${ident(name)}`);
    return `SELECT * ${texts.length ? `REPLACE (${texts.join(", ")}) ` : ""}FROM ${read(group.flatMap(kind => kind.files))}`;
  });
  return { from: `(${parts.join(" UNION ALL BY NAME ")})`, names };
}
