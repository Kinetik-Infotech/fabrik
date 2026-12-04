// The mtd skill's two scripts, run as the agent runs them: written out from the served reference, exactly as they are.
// Covers the map check, a nil return, a period key of digits, and the Income Tax checks. Needs Python 3 and no packages:
// the figures script's checks are called without its workbook reader.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const REFERENCE = join(ROOT, "setup", "skills", "mtd", "references", "workbook.md");
const CREATE = join(ROOT, "plugins", "fabrik", "skills", "code", "create_workbook.py");
const python = [["python3"], ["python"], ["py", "-3"]].find(one => spawnSync(one[0], [...one.slice(1), "-c", "import sys"]).status === 0);
const skip = python ? false : "needs Python 3";

const run = (args, cwd) => spawnSync(python[0], [...python.slice(1), ...args], { cwd, encoding: "utf8" });

/** A new folder with the two scripts from the reference, and the inputs a VAT return reads. */
function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), "fabrik-mtd-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [sheets, figures] = [...readFileSync(REFERENCE, "utf8").matchAll(/```python\n([\s\S]*?)```/g)].map(m => m[1]);
  writeFileSync(join(dir, "mtd_sheets.py"), sheets);
  writeFileSync(join(dir, "mtd_figures.py"), figures);
  writeFileSync(join(dir, "map.csv"), "category,field,second_field\nSales,totalValueSalesExVAT,vatDueSales\nMaterials,totalValuePurchasesExVAT,vatReclaimedCurrPeriod\nTransfers,,\n");
  writeFileSync(join(dir, "tx.csv"), "date,source,description,category,net,vat,disallowable\n2026-07-02,bank row 2,Item 1,Sales,100,20,\n");
  writeFileSync(join(dir, "inputs.json"), JSON.stringify({ return: "vat", period_start: "2026-07-01", period_end: "2026-09-30", period_key: "0418", vat_scheme: "standard" }));
  return dir;
}

const json = (dir, name) => JSON.parse(readFileSync(join(dir, name), "utf8"));

/** The text of one file in an .xlsx, which is a zip; create_workbook stores or deflates each part. */
function zipPart(file, wanted) {
  const buf = readFileSync(file);
  for (let at = 0; at < buf.length - 30;) {
    if (buf.readUInt32LE(at) !== 0x04034b50) break;
    const method = buf.readUInt16LE(at + 8), size = buf.readUInt32LE(at + 18), nameLen = buf.readUInt16LE(at + 26), extra = buf.readUInt16LE(at + 28);
    const name = buf.toString("utf8", at + 30, at + 30 + nameLen), start = at + 30 + nameLen + extra, data = buf.subarray(start, start + size);
    if (name === wanted) return (method === 8 ? zlib.inflateRawSync(data) : data).toString("utf8");
    at = start + size;
  }
  return null;
}

test("a map row whose field isn't one of the return's HMRC fields is refused, each listed, and nothing is written", { skip }, (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, "map.csv"), "category,field,second_field\nSales,totalValueSalesExVAT,vatDueSales\nMaterials,vatReclaimedCurrPeriod,totalValuePurchasesExVAT\nPhone,purchases,\n");
  const ran = run(["mtd_sheets.py", "tx.csv", "map.csv", "inputs.json", "vat"], dir);
  assert.equal(ran.status, 1, ran.stderr);
  const { problems } = JSON.parse(ran.stdout);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /row 3, Materials: field 'vatReclaimedCurrPeriod' .*second_field 'totalValuePurchasesExVAT'/);
  assert.match(problems[1], /row 4, Phone: field 'purchases'/);
  assert.deepEqual(readdirSync(dir).filter(f => f.startsWith("vat-")), []);
});

test("a nil return builds, with no rule or format range that runs backwards", { skip }, (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, "tx.csv"), "date,source,description,category,net,vat,disallowable\n");
  const ran = run(["mtd_sheets.py", "tx.csv", "map.csv", "inputs.json", "vat"], dir);
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  for (const item of [...json(dir, "vat-rules.json"), ...json(dir, "vat-formats.json")]) {
    const [, r1, r2] = /^[A-Z]+(\d+)(?::[A-Z]+(\d+))?$/.exec(item.range);
    assert.ok(Number(r2 ?? r1) >= Number(r1), `${item.sheet}!${item.range} runs backwards`);
  }
  writeFileSync(join(dir, "model.json"), JSON.stringify({ sheets: json(dir, "vat-sheets.json"), names: json(dir, "vat-names.json"), formats: json(dir, "vat-formats.json"), rules: json(dir, "vat-rules.json") }));
  const built = run([CREATE, join(dir, "vat.xlsx"), join(dir, "model.json")], dir);
  assert.equal(built.status, 0, built.stdout + built.stderr);
});

test("a period key of digits stays text, with its leading zero, in the inputs and the workbook", { skip }, (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, "inputs.json"), '{"return": "vat", "period_start": "2026-07-01", "period_end": "2026-09-30", "period_key": "0418", "vat_scheme": "standard"}');
  assert.equal(run(["mtd_sheets.py", "tx.csv", "map.csv", "inputs.json", "vat"], dir).status, 0);
  const inputs = json(dir, "vat-sheets.json").find(s => s.name === "Inputs").rows;
  assert.deepEqual(inputs.find(r => r[0] === "Period key"), ["Period key", "0418"]);
  writeFileSync(join(dir, "model.json"), JSON.stringify({ sheets: json(dir, "vat-sheets.json"), names: json(dir, "vat-names.json"), formats: json(dir, "vat-formats.json"), rules: json(dir, "vat-rules.json") }));
  assert.equal(run([CREATE, join(dir, "vat.xlsx"), join(dir, "model.json")], dir).status, 0);
  const workbook = zipPart(join(dir, "vat.xlsx"), "xl/workbook.xml");
  const order = [...workbook.matchAll(/<sheet [^>]*name="([^"]+)"/g)].map(m => m[1]);
  const sheet = zipPart(join(dir, "vat.xlsx"), `xl/worksheets/sheet${order.indexOf("Inputs") + 1}.xml`);
  const cell = /<c r="B5"[^>]*>[\s\S]*?<\/c>/.exec(sheet)?.[0] ?? "";
  assert.match(cell, /t="inlineStr"/, cell);
  assert.match(cell, /0418/, cell);
  // A key read back as a number, as a spreadsheet program may save it, gets its leading zero again.
  const ran = run(["-c", "from mtd_figures import period_key as k; print(k(418), k(418.0), k('26C3'), k(None) == '')"], dir);
  assert.equal(ran.stdout.trim(), "0418 0418 26C3 True", ran.stderr);
});

test("the Income Tax checks: dates, consolidated expenses and what HMRC allows beside them, and the £90,000 limit", { skip }, (t) => {
  const dir = folder(t);
  const cases = [
    ["uk-property", "2026-04-06", "2026-10-05", { "ukProperty.income.periodAmount": "20000", "ukProperty.expenses.consolidatedExpenses": "3000", "ukProperty.expenses.residentialFinancialCost": "1200", "ukProperty.expenses.residentialFinancialCostsCarriedForward": "300", "ukProperty.expenses.rentARoom.amountClaimed": "100" }],
    ["uk-property", "2026-04-06", "2026-10-05", { "ukProperty.income.periodAmount": "20000", "ukProperty.expenses.consolidatedExpenses": "3000", "ukProperty.expenses.repairsAndMaintenance": "50" }],
    ["self-employment", "2026-04-06", "2026-10-05", { "periodIncome.turnover": "20000", "periodExpenses.consolidatedExpenses": "3000", "periodDisallowableExpenses.adminCostsDisallowable": "40" }],
    ["self-employment", "2026-04-06", "2026-10-05", { "periodIncome.turnover": "85000", "periodIncome.other": "5000", "periodExpenses.consolidatedExpenses": "3000" }],
    ["uk-property", "2026-04-06", "2027-01-05", { "ukProperty.income.periodAmount": "89999.99", "ukProperty.expenses.consolidatedExpenses": "3000" }],
    ["self-employment", "2026-05-01", "2026-10-05", { "periodIncome.turnover": "1" }],
    ["self-employment", "2026-04-06", "2026-09-30", { "periodIncome.turnover": "1" }],
    ["self-employment", "2026-04-01", "2026-09-30", { "periodIncome.turnover": "1" }],
    ["uk-property", "2026-04-06", "2027-04-05", { "ukProperty.income.periodAmount": "1" }],
    ["uk-property", "2026-04-06", "2027-07-05", { "ukProperty.income.periodAmount": "1" }],
  ];
  writeFileSync(join(dir, "cases.json"), JSON.stringify(cases));
  const ran = run(["-c", "import json; from decimal import Decimal as D; from mtd_figures import problems_of\n" +
    "print(json.dumps([problems_of(k, s, e, {f: D(v) for f, v in m.items()}) for k, s, e, m in json.load(open('cases.json'))]))"], dir);
  assert.equal(ran.status, 0, ran.stderr);
  const got = JSON.parse(ran.stdout);
  assert.deepEqual(got[0], [], "HMRC allows residential finance costs and rent-a-room beside consolidated property expenses");
  assert.match(got[1].join(), /consolidatedExpenses is given with ukProperty\.expenses\.repairsAndMaintenance/);
  assert.match(got[2].join(), /consolidatedExpenses is given with periodDisallowableExpenses\.adminCostsDisallowable/);
  assert.match(got[3].join(), /income so far is £90,000\.00, at or over HMRC's £90,000 limit/);
  assert.deepEqual(got[4], [], "£89,999.99 is below the limit");
  assert.match(got[5].join(), /starts 2026-05-01/);
  assert.match(got[6].join(), /ends 2026-09-30: from 2026-04-06 it ends on a quarter end/);
  assert.deepEqual(got[7], [], "calendar quarters run from 1 April to 30 September");
  assert.deepEqual(got[8], [], "the last update runs to 5 April");
  assert.match(got[9].join(), /outside the tax year/);
  assert.ok(!existsSync(join(dir, "vat-sheets.json")));
});

test("the mtd skill says a passed deadline in one line, takes software named in the request, and hands over without an accountant", () => {
  const skill = readFileSync(join(ROOT, "setup", "skills", "mtd", "SKILL.md"), "utf8");
  assert.match(skill, /When the period's deadline is before today, the agent says so plainly, in one line/);
  assert.match(skill, /It never says what HMRC will do about it/);
  assert.match(skill, /\*\*The person names the software in their message,\*\*[^\n]*The agent doesn't ask again\./);
  assert.match(skill, /`accountant` in the business profile is `none`, or says there isn't one, such as "none yet"/);
  assert.match(skill, /an accountant or bookkeeper who files VAT or Income Tax returns/);
  for (const name of ["mtd", "business"]) {
    assert.match(readFileSync(join(ROOT, "setup", "skills", name, "SKILL.md"), "utf8"), /the model record `Business profile: <name>`/, name);
  }
});
