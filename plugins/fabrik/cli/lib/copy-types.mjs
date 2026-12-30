import { ident, literal, literals } from "./duckdb.mjs";

export const numberText = value => `list_transform([regexp_replace(regexp_replace(${value}::VARCHAR, '\\.0$', ''), '^-0$', '0')], lambda s: CASE WHEN NOT contains(s, 'e') THEN s ELSE list_transform([{
  sign: CASE WHEN starts_with(s, '-') THEN '-' ELSE '' END, digits: regexp_extract(s, '^-?([0-9.]+)e', 1), power: regexp_extract(s, 'e[+]?(.*)$', 1)::INTEGER }],
  lambda n: n.sign || CASE WHEN n.power BETWEEN 0 AND 20 THEN rpad(replace(n.digits, '.', ''), n.power + 1, '0')
    WHEN n.power BETWEEN -6 AND -1 THEN '0.' || repeat('0', -n.power - 1) || replace(n.digits, '.', '')
    ELSE n.digits || CASE WHEN n.power < 0 THEN 'e-' ELSE 'e+' END || abs(n.power) END)[1] END)[1]`;

function innerTypes(text) {
  const parts = [];
  let depth = 0, quoted = false, from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') quoted = !quoted;
    else if (quoted) continue;
    else if ("([".includes(c)) depth++;
    else if (")]".includes(c)) depth--;
    else if (c === "," && !depth) { parts.push(text.slice(from, i).trim()); from = i + 1; }
  }
  return [...parts, text.slice(from).trim()];
}
const memberOf = part => {
  const [, quoted, plain, type] = /^(?:"((?:[^"]|"")*)"|(\S+)) ([^]*)$/.exec(part);
  return { name: quoted === undefined ? plain : quoted.replaceAll('""', '"'), type };
};

export const CLOCKS = /^TIME$/, DATES = /^(DATE|TIMESTAMP.*)$/;
export function asWritten(type, kept) {
  if (/\[\d*\]$/.test(type)) { const list = /\[\d*\]$/.exec(type)[0]; return asWritten(type.slice(0, -list.length), kept) + list; }
  if (type.startsWith("STRUCT(")) return `STRUCT(${innerTypes(type.slice(7, -1)).map(memberOf).map(m => `${ident(m.name)} ${asWritten(m.type, kept)}`).join(", ")})`;
  if (type.startsWith("MAP(")) return `MAP(${innerTypes(type.slice(4, -1)).map(of => asWritten(of, kept)).join(", ")})`;
  return kept.test(type) ? "VARCHAR" : type;
}

const small = name => name.replace(/[A-Z]/g, c => c.toLowerCase());
export const inAnyCase = (names, name) => names.includes(name) ? name : names.find(held => small(held) === small(name));
const byName = entries => Object.assign(Object.create(null), Object.fromEntries(entries));

const HOLDERS = ["struct", "list", "map"];
const TIME_PARTS = ["dateTime", "date", "timeZone"];

function leafKind({ type, converted_type: converted, logical_type: logical }) {
  const is = (old, now) => (converted ?? "").startsWith(old) || (logical ?? "").startsWith(now);
  if (is("JSON", "JsonType")) return "json";
  if (is("UTF8", "StringType")) return "text";
  if (is("TIMESTAMP", "TimestampType")) return "time";
  if (is("DATE", "DateType")) return "date";
  if (is("TIME_M", "TimeType")) return "clock";
  if (is("NULL", "NullType")) return "empty";
  if (is("UUID", "UUIDType")) return "uuid";
  return type === "BOOLEAN" ? "boolean" : "number";
}

const LARGEST_DOUBLE_WHOLE = "9007199254740991";
const isWhole = node => /^INT/.test(node.type ?? "") && !/^DECIMAL/.test(node.converted_type ?? "");

function shapeOf(node) {
  if (node.converted_type === "LIST") return { kind: "list", of: shapeOf(node.children[0]?.children[0] ?? node.children[0]) };
  if (node.converted_type === "MAP") return { kind: "map", of: shapeOf(node.children[0].children[1]) };
  if (node.children.length) return { kind: "struct", fields: byName(node.children.map(c => [c.name, shapeOf(c)])) };
  const kind = leafKind(node);
  return kind === "number" && isWhole(node) ? { kind, whole: true } : { kind };
}

function columnShapes(rows) {
  let at = 0;
  const take = () => {
    const row = rows[at++];
    return { ...row, children: Array.from({ length: Number(row.num_children ?? 0) }, take) };
  };
  return shapeOf(take()).fields ?? {};
}

const held = shapes => shapes.filter(s => s && s.kind !== "empty");
const kindsOf = shapes => new Set(held(shapes).map(s => s.kind));

function clash(all) {
  const shapes = held(all), kinds = kindsOf(shapes);
  if (kinds.has("json")) return kinds.has("text");
  if (!HOLDERS.some(kind => kinds.has(kind))) return false;
  if (kinds.has("map") && [...kinds].every(kind => kind === "map" || kind === "struct")) {
    const values = shapes.flatMap(s => s.kind === "map" ? [s.of] : Object.values(s.fields));
    return clash(values) || (kinds.size > 1 && kindsOf(values).size > 1 && !kindsOf(values).has("json"));
  }
  if (kinds.size > 1) return true;
  if (kinds.has("list")) return clash(shapes.map(s => s.of));
  return [...new Set(shapes.flatMap(s => Object.keys(s.fields)))].some(name => clash(shapes.map(s => s.fields[name])));
}

const SCALARS = ["text", "number", "whole", "boolean", "uuid", "time", "date", "clock", "json"];
const scalarClash = kinds => kinds.size > 1 && [...kinds].every(kind => SCALARS.includes(kind)) && ![...kinds].every(kind => kind === "time" || kind === "date");
const differs = shapes => clash(shapes) || scalarClash(kindsOf(shapes));
const onlyJson = shapes => { const kinds = kindsOf(shapes); return kinds.size === 1 && kinds.has("json"); };
const wholeBesideDecimal = shapes => { const numbers = shapes.filter(s => s?.kind === "number"); return numbers.some(s => s.whole) && numbers.some(s => !s.whole); };

const isEmpty = shape => shape.kind === "empty";
const apart = shapes => clash(shapes) || kindsOf(shapes).size > 1 || new Set(shapes.filter(Boolean).map(isEmpty)).size > 1;

const unsureIn = (files, shapes, columns) => columns.filter(name => { const all = files.map(f => shapes.get(f)[name]); return scalarClash(kindsOf(all)) || wholeBesideDecimal(all); });

async function settleKinds(db, files, { shapes, spelled }, unsure) {
  if (!unsure.length) return;
  const seen = await db.all(`SELECT file_name, path_in_schema AS name, coalesce(count(stats_null_count) = count(*) AND sum(stats_null_count) = sum(num_values), false) AS empty,
    coalesce(bool_or(type = 'INT64' AND greatest(abs(TRY_CAST(stats_max AS HUGEINT)), abs(TRY_CAST(stats_min AS HUGEINT))) > ${LARGEST_DOUBLE_WHOLE}), false) AS large
    FROM parquet_metadata(${literals(files)}) WHERE list_contains(${literals([...new Set([...spelled.values()].flatMap(names => [...names].filter(([, as]) => unsure.includes(as)).map(([name]) => name)))])}, path_in_schema) GROUP BY ALL`);
  for (const s of seen) s.name = spelled.get(s.file_name).get(s.name);
  for (const { file_name: file, name, empty } of seen) if (empty) shapes.get(file)[name] = { kind: "empty" };
  for (const name of new Set(seen.filter(s => s.large).map(s => s.name))) {
    const held = files.map(f => shapes.get(f)[name]);
    if (wholeBesideDecimal(held)) for (const shape of held) if (shape?.whole) shape.kind = "whole";
  }
}

const isTime = shape => Object.entries(shape.fields).every(([name, part]) => TIME_PARTS.includes(name) && part.kind !== "json" && !HOLDERS.includes(part.kind));
const timeText = value => `regexp_replace(regexp_replace(${value}::VARCHAR, '^(\\d{4}-\\d{2}-\\d{2}) (\\d{2}:\\d{2}:\\d{2}.*)$', '\\1T\\2'), '^(\\d{4}-\\d{2}-\\d{2}T.*)\\+00$', '\\1Z')`;

function asText(column, shapes) {
  const c = ident(column);
  const [kind] = kindsOf(shapes);
  if (!kind) return "NULL";
  if (kind === "json") return `${c}->>'$'`;
  if (kind === "time") return timeText(`${c}::TIMESTAMPTZ`);
  if (kind === "number") return `regexp_replace(${c}::VARCHAR, '\\.0$', '')`;
  if (!HOLDERS.includes(kind)) return `${c}::VARCHAR`;
  const structs = shapes.filter(s => s.kind === "struct");
  const times = ["dateTime", "date"].filter(name => structs.some(s => name in s.fields));
  if (kind === "struct" && times.length && structs.every(isTime)) return `coalesce(${times.map(name => timeText(`${c}.${ident(name)}`)).join(", ")})`;
  return `to_json(${c})::VARCHAR`;
}

async function shapesOf(db, files) {
  const rows = Map.groupBy(await db.all(`SELECT file_name, name, type, num_children, converted_type, logical_type FROM parquet_schema(${literals(files)})`), r => r.file_name);
  const shapes = new Map(), spelled = new Map(), known = new Map();
  for (const file of files) {
    const used = new Set(), names = new Map(), own = [];
    for (const [name, shape] of Object.entries(columnShapes(rows.get(file)))) {
      let one = name;
      for (let i = 1; used.has(small(one)); i++) one = `${name}_${i}`;
      used.add(small(one));
      if (!known.has(small(one))) known.set(small(one), one);
      names.set(name, known.get(small(one)));
      own.push([known.get(small(one)), shape]);
    }
    spelled.set(file, names);
    shapes.set(file, byName(own));
  }
  return { shapes, spelled, names: [...known.values()] };
}

export async function readCopies(db, files) {
  const read = list => `read_parquet(${literals(list)}, union_by_name = true, filename = 'fabrik_file', file_row_number = true)`;
  const names = (await db.all(`SELECT column_name FROM (DESCRIBE SELECT * FROM ${read(files)})`)).map(f => f.column_name);
  const columns = names.filter(name => !["fabrik_file", "file_row_number"].includes(name));
  if (files.length < 2) return { from: read(files), names };

  const held = await shapesOf(db, files), { shapes } = held;
  await settleKinds(db, files, held, unsureIn(files, shapes, columns));
  const kinds = [...Map.groupBy(files, file => JSON.stringify(columns.map(name => shapes.get(file)[name] ?? null)))]
    .map(([key, list]) => ({ files: list, shapes: byName(JSON.parse(key).map((shape, i) => [columns[i], shape])) }));
  const mixed = columns.filter(name => {
    const all = kinds.map(kind => kind.shapes[name]).filter(Boolean);
    return differs(all) || (all.some(isEmpty) && !all.every(isEmpty));
  });
  if (!mixed.length) return { from: read(files), names };

  const settled = new Set(mixed.filter(name => { const all = kinds.map(kind => kind.shapes[name]); return differs(all) || onlyJson(all); }));
  const groups = [];
  for (const kind of kinds) {
    const group = groups.find(g => !mixed.some(name => apart([...g, kind].map(k => k.shapes[name]))));
    if (group) group.push(kind); else groups.push([kind]);
  }
  const parts = groups.map(group => {
    const texts = mixed.map(name => [name, group.map(kind => kind.shapes[name]).filter(Boolean)])
      .filter(([name, shapes]) => shapes.length && (settled.has(name) || shapes.every(isEmpty)))
      .map(([name, shapes]) => `${asText(name, shapes)} AS ${ident(name)}`);
    return `SELECT * ${texts.length ? `REPLACE (${texts.join(", ")}) ` : ""}FROM ${read(group.flatMap(kind => kind.files))}`;
  });
  return { from: `(${parts.join(" UNION ALL BY NAME ")})`, names };
}

const FAR = "9007199254740991";
const MOMENT = "%Y-%m-%dT%H:%M:%S.%gZ";
const wholeText = text => `CASE WHEN regexp_matches(${text}, '^-?\\d{1,19}$') THEN ${text} ELSE ${numberText(`TRY_CAST(${text} AS DOUBLE)`)} END`;
const JSON_PARTS = `"(?:[^"\\\\]|\\\\.)*"|-?[0-9][0-9.eE+-]*|[^"0-9-]+`;
const parsedJson = c => `array_to_string(list_transform(regexp_extract_all(${c}::VARCHAR, '${JSON_PARTS}'), lambda part:
  CASE WHEN starts_with(part, '"') THEN to_json(part::JSON->>'$')::VARCHAR WHEN regexp_matches(part, '^[-0-9]') THEN ${numberText("part::DOUBLE")} ELSE regexp_replace(part, '\\s+', '', 'g') END), '')`;

function jsonOf(c, shape, depth = 0) {
  const inside = (value, of) => `coalesce(${jsonOf(value, of, depth + 1)}, 'null')`, one = `item${depth}`;
  switch (shape.kind) {
    case "empty": return "NULL";
    case "json": return parsedJson(c);
    case "text": return `to_json(${c})::VARCHAR`;
    case "boolean": return `${c}::VARCHAR`;
    case "uuid": case "date": return `'"' || ${c}::VARCHAR || '"'`;
    case "clock": return `date_diff('microsecond', TIME '00:00:00', ${c})::VARCHAR`;
    case "time": return `'"' || strftime(${c}::TIMESTAMPTZ, '${MOMENT}') || '"'`;
    case "list": return `'[' || array_to_string(list_transform(${c}, lambda ${one}: ${inside(one, shape.of)}), ',') || ']'`;
    case "map": return `'{' || array_to_string(list_transform(map_entries(${c}), lambda ${one}: to_json(${one}.key)::VARCHAR || ':' || ${inside(`${one}.value`, shape.of)}), ',') || '}'`;
    case "struct": return `CASE WHEN ${c} IS NOT NULL THEN '{' || ${Object.entries(shape.fields)
      .map(([name, of]) => `${literal(`${JSON.stringify(name)}:`)} || ${inside(`${c}.${ident(name)}`, of)}`).join(" || ',' || ")} || '}' END`;
  }
  return shape.whole ? `CASE WHEN ${c}::HUGEINT BETWEEN -${FAR} AND ${FAR} THEN ${c}::VARCHAR ELSE '"' || ${c}::VARCHAR || '"' END` : numberText(c);
}

function textOf(c, shape) {
  switch (shape.kind) {
    case "empty": return "NULL";
    case "number": case "whole": return numberText(c);
    case "time": return timeText(`${c}::TIMESTAMPTZ`);
    case "json": return `CASE WHEN json_type(${c}) IN ('OBJECT', 'ARRAY') THEN ${parsedJson(c)} WHEN json_type(${c}) IN ('DOUBLE', 'BIGINT', 'UBIGINT', 'HUGEINT') THEN ${wholeText(`(${c}->>'$')`)} ELSE ${c}->>'$' END`;
    case "list": case "map": return jsonOf(c, shape);
    case "struct": {
      const { dateTime, date } = shape.fields;
      if (!Object.keys(shape.fields).every(name => TIME_PARTS.includes(name))) return jsonOf(c, shape);
      const parts = [dateTime && textOf(`${c}."dateTime"${dateTime.kind === "date" ? "::TIMESTAMPTZ" : ""}`, dateTime.kind === "date" ? { kind: "time" } : dateTime),
        date && textOf(`${c}."date"${date.kind === "time" ? "::DATE" : ""}`, date.kind === "time" ? { kind: "date" } : date)].filter(Boolean);
      return parts.length ? `coalesce(${parts.join(", ")})` : "NULL";
    }
  }
  return `${c}::VARCHAR`;
}

const HELD_AS_JSON = { struct: "object", map: "object", list: "list" };
function shownAs(shapes) {
  const kinds = new Set([...kindsOf(shapes)].map(kind => HELD_AS_JSON[kind] ?? kind));
  if (kinds.has("json") || kinds.has("clock") || kinds.has("whole")) return "text";
  if (kinds.size > 1) return [...kinds].every(kind => kind === "time" || kind === "date") ? "itself" : "text";
  return kinds.has("object") || kinds.has("list") ? "json" : "itself";
}

export async function readForQuery(db, files) {
  const held = await shapesOf(db, files), { shapes, names } = held;
  const inFiles = name => files.map(file => shapes.get(file)[name]).filter(Boolean);
  await settleKinds(db, files, held, names.filter(name => kindsOf(inFiles(name)).size > 1 || wholeBesideDecimal(inFiles(name))));
  const shown = new Map(names.map(name => [name, shownAs(inFiles(name))]));
  const alike = file => JSON.stringify(names.map(name => {
    const shape = shapes.get(file)[name];
    return !shape ? null : shown.get(name) === "itself" && !isEmpty(shape) ? "itself" : shape;
  }));
  const parts = [...Map.groupBy(files, alike).values()].map(list => {
    const changed = Object.entries(shapes.get(list[0])).filter(([name, shape]) => shown.get(name) !== "itself" || isEmpty(shape))
      .map(([name, shape]) => `${isEmpty(shape) ? "NULL" : shown.get(name) === "json" ? `(${jsonOf(ident(name), shape)})::JSON` : textOf(ident(name), shape)} AS ${ident(name)}`);
    return `SELECT * ${changed.length ? `REPLACE (${changed.join(", ")}) ` : ""}FROM read_parquet(${literals(list)}, union_by_name = true, filename = 'fabrik_file', file_row_number = true)`;
  });
  const named = [...names, "fabrik_file", "file_row_number"].map(name => `${ident(name)} AS ${ident(name)}`).join(", ");
  return { from: `(SELECT ${named} FROM (${parts.join(" UNION ALL BY NAME ")}))`, names };
}
