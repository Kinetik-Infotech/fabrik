# The workbook and the figures file

Two scripts do the work, with Python 3 and, for the figures, openpyxl. They need the fabrik plugin, in a Code session. The agent writes each one into the session's folder from the blocks below, exactly as they are, and runs it there. When openpyxl is missing, the agent installs it as the fabrik plugin's `fabrik:code` skill says under "No module named".

## 1. The inputs

The agent writes three files in the session's folder:

- `<period>-transactions.csv`, as the skill's section 5 says;
- `<period>-map.csv`, with the columns `category`, `field` and `second_field`, one row for each of the return's categories in the approved map;
- `<period>-inputs.json`, such as `{"return": "vat", "period_start": "2026-07-01", "period_end": "2026-09-30", "period_key": "26C3", "vat_scheme": "standard"}`. The period key is text in quotes, so a key of digits such as `"0418"` keeps its leading zero. For an Income Tax update, `return` is `self-employment` or `uk-property`, `period_start` is 6 April, and there is no `period_key` or `vat_scheme`.

## 2. The sheets

`mtd_sheets.py` writes the sheets, the names, the number formats and the input rules for the fabrik plugin's `create_workbook`:

```sh
python3 mtd_sheets.py <period>-transactions.csv <period>-map.csv <period>-inputs.json <period>
```

The agent then runs `create_workbook`, as the fabrik plugin's `fabrik:code` skill runs it, with `new_file` `<period>.xlsx`, `sheets` `@<period>-sheets.json`, `names` `@<period>-names.json`, `formats` `@<period>-formats.json` and `rules` `@<period>-rules.json`. It checks every formula first. On any problem it writes nothing, and the agent gives the person the problem.

`mtd_sheets.py` refuses a map row whose `field` or `second_field` isn't one of the return's fields in `fields.md`. It lists each such row, and writes nothing. A return with no transactions, a nil return, still builds, and gives all zeros.

```python
"""Builds the model file for create_workbook from a period's transactions, the approved category map and the inputs.

Run with: python3 mtd_sheets.py transactions.csv map.csv inputs.json <prefix>

Writes <prefix>-sheets.json, <prefix>-names.json, <prefix>-formats.json and <prefix>-rules.json, for create_workbook.

transactions.csv: date (YYYY-MM-DD), source, description, category, net, vat, disallowable.
map.csv: category, field, second_field.
inputs.json: return ("vat", "self-employment" or "uk-property"), period_start, period_end (YYYY-MM-DD),
period_key (as text, such as "0418") and vat_scheme for a VAT return. A map row whose field or second_field is not
one of the return's HMRC fields is refused, each listed, and nothing is written.
"""
import csv, json, sys
from datetime import date

VAT = [("vatDueSales", "vat2"), ("vatDueAcquisitions", "vat2"), ("totalVatDue", "=ROUND(B2+B3,2)"),
       ("vatReclaimedCurrPeriod", "vat2"), ("netVatDue", "=ROUND(ABS(B4-B5),2)"),
       ("totalValueSalesExVAT", "net0"), ("totalValuePurchasesExVAT", "net0"),
       ("totalValueGoodsSuppliedExVAT", "net0"), ("totalAcquisitionsExVAT", "net0")]
EXPENSES = ["costOfGoods", "paymentsToSubcontractors", "wagesAndStaffCosts", "carVanTravelExpenses", "premisesRunningCosts",
            "maintenanceCosts", "adminCosts", "businessEntertainmentCosts", "advertisingCosts", "interestOnBankOtherLoans",
            "financeCharges", "irrecoverableDebts", "professionalFees", "depreciation", "otherExpenses"]
SELF_EMPLOYMENT = ([(f"periodIncome.{f}", "net") for f in ("turnover", "other", "taxTakenOffTradingIncome")]
                   + [("periodExpenses.consolidatedExpenses", "net")] + [(f"periodExpenses.{f}", "net") for f in EXPENSES]
                   + [(f"periodDisallowableExpenses.{f}Disallowable", "dis") for f in EXPENSES])
UK_PROPERTY = ([(f"ukProperty.income.{f}", "net") for f in ("periodAmount", "premiumsOfLeaseGrant", "reversePremiums", "otherIncome", "taxDeducted")]
               + [("ukProperty.income.rentARoom.rentsReceived", "net"), ("ukProperty.expenses.consolidatedExpenses", "net")]
               + [(f"ukProperty.expenses.{f}", "net") for f in ("premisesRunningCosts", "repairsAndMaintenance", "financialCosts", "professionalFees",
                                                               "costOfServices", "travelCosts", "other", "residentialFinancialCost",
                                                               "residentialFinancialCostsCarriedForward")]
               + [("ukProperty.expenses.rentARoom.amountClaimed", "net")])
FIELDS = {"vat": VAT, "self-employment": SELF_EMPLOYMENT, "uk-property": UK_PROPERTY}
# The fields a category may map to, for each return: its field, and its second field (or none).
MAPPABLE = {
    "vat": ({f for f, how in VAT if how == "net0"}, {f for f, how in VAT if how == "vat2"}),
    "self-employment": ({f for f, how in SELF_EMPLOYMENT if how == "net"}, {f for f, how in SELF_EMPLOYMENT if how == "dis"}),
    "uk-property": ({f for f, how in UK_PROPERTY if how == "net"}, set()),
}
IN_PERIOD = 'Transactions!$A:$A,">="&period_start,Transactions!$A:$A,"<="&period_end'


def serial(text):
    """A YYYY-MM-DD date as the day number a spreadsheet keeps."""
    return (date.fromisoformat(text) - date(1899, 12, 30)).days


def number(text):
    return round(float(text), 2) if str(text or "").strip() else 0


def main(tx_file, map_file, inputs_file, prefix):
    with open(inputs_file) as f:
        inputs = json.load(f)
    kind = inputs["return"]
    with open(tx_file, newline="") as f:
        tx = list(csv.DictReader(f))
    with open(map_file, newline="") as f:
        cmap = list(csv.DictReader(f))
    fields, seconds = MAPPABLE[kind]
    bad = [f"map.csv row {at}, {m['category']}: " + "; ".join(
               ([f"field {m['field']!r} is not one of {kind}'s fields"] if m.get("field") and m["field"] not in fields else [])
               + ([f"second_field {m['second_field']!r} is not one of {kind}'s second fields"] if m.get("second_field") and m["second_field"] not in seconds else []))
           for at, m in enumerate(cmap, start=2)
           if (m.get("field") and m["field"] not in fields) or (m.get("second_field") and m["second_field"] not in seconds)]
    if bad:
        print(json.dumps({"problems": bad}, indent=1))
        return 1
    n = len(tx) + 1
    last = max(n, 2)  # a nil return has no transactions, and its ranges still end at row 2
    look = lambda col, r: f'=IFERROR(INDEX(Map!${col}:${col},MATCH($D{r},Map!$A:$A,0))&"","")'
    tx_rows = [["Date", "Source", "Description", "Category", "Net", "VAT", "Disallowable", "Field", "Second field", "Mapped"]]
    for r, t in enumerate(tx, start=2):
        tx_rows.append([serial(t["date"]), t["source"], t["description"], t["category"], number(t["net"]), number(t["vat"]),
                        number(t.get("disallowable")), look("B", r), look("C", r),
                        f'=IF(ISNA(MATCH($D{r},Map!$A:$A,0)),"Not in map","OK")'])
    map_rows = [["Category", "Field", "Second field"]] + [[m["category"], m["field"], m.get("second_field", "")] for m in cmap]
    in_rows = [["Input", "Value"], ["Period start", serial(inputs["period_start"])], ["Period end", serial(inputs["period_end"])],
               ["Return", kind], ["Period key", str(inputs.get("period_key") or "")], ["VAT scheme", inputs.get("vat_scheme", "")]]
    names = [{"name": "period_start", "ref": "Inputs!B2"}, {"name": "period_end", "ref": "Inputs!B3"},
             {"name": "return_kind", "ref": "Inputs!B4"}, {"name": "period_key", "ref": "Inputs!B5"}, {"name": "vat_scheme", "ref": "Inputs!B6"}]
    ret = [["Field", "Value", "Check"]]
    for field, how in FIELDS[kind]:
        r = len(ret) + 1
        if how.startswith("="):
            value = how
        elif how == "vat2":
            value = f"=ROUND(SUMIFS(Transactions!$F:$F,Transactions!$I:$I,$A{r},{IN_PERIOD}),2)"
        elif how == "net0":
            value = f"=TRUNC(SUMIFS(Transactions!$E:$E,Transactions!$H:$H,$A{r},{IN_PERIOD}))"
        elif how == "dis":
            value = f"=ROUND(SUMIFS(Transactions!$G:$G,Transactions!$I:$I,$A{r},{IN_PERIOD}),2)"
        else:
            value = f"=ROUND(SUMIFS(Transactions!$E:$E,Transactions!$H:$H,$A{r},{IN_PERIOD}),2)"
        check = '="OK"'
        if field == "totalVatDue":
            check = f'=IF(B{r}=ROUND(B2+B3,2),"OK","Box 3 is not box 1 plus box 2")'
        elif field == "netVatDue":
            check = f'=IF(B{r}<0,"Box 5 is negative",IF(B4>=B5,"OK: to pay","OK: to reclaim"))'
        elif how == "net0":
            check = f'=IF(B{r}=INT(B{r}),"OK","Has pence")'
        ret.append([field, value, check])
    r = len(ret) + 1
    ret.append(["Transactions not in the map", '=COUNTIF(Transactions!$J:$J,"Not in map")', f'=IF(B{r}=0,"OK","Map each category first")'])
    cats = [m["category"] for m in cmap]
    rules = [{"sheet": "Transactions", "range": f"E2:G{last}", "min": -9999999999999.99, "max": 9999999999999.99}]
    if cats and len(",".join(cats)) <= 255 and not any("," in c or '"' in c for c in cats):
        rules.append({"sheet": "Transactions", "range": f"D2:D{last}", "list": cats})
    if kind == "vat":
        rules.append({"sheet": "Inputs", "range": "B6", "list": ["standard", "cash"]})
    formats = [{"sheet": "Transactions", "range": f"A2:A{last}", "format": "yyyy-mm-dd"},
               {"sheet": "Inputs", "range": "B2:B3", "format": "yyyy-mm-dd"},
               {"sheet": "Inputs", "range": "B5", "format": "@"},
               {"sheet": "Transactions", "range": f"E2:G{last}", "format": "#,##0.00"},
               {"sheet": "Return", "range": f"B2:B{len(ret)}", "format": "#,##0.00"}]
    sheets = [{"name": "Return", "rows": ret}, {"name": "Inputs", "rows": in_rows},
              {"name": "Map", "rows": map_rows}, {"name": "Transactions", "rows": tx_rows}]
    for part, value in (("sheets", sheets), ("names", names), ("formats", formats), ("rules", rules)):
        with open(f"{prefix}-{part}.json", "w") as f:
            json.dump(value, f, indent=1)
    print(json.dumps({"transactions": len(tx), "categories": len(cmap), "fields": len(ret) - 2}))
    return 0


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:]))
```

## 3. Working the figures out

The workbook holds formulas without their results until a spreadsheet program opens and saves it. The person opens `<period>.xlsx` in Excel and saves it. Where LibreOffice is installed, the agent works them out itself, into a folder of their own, and reads that copy:

```sh
soffice --headless --calc --convert-to xlsx --outdir worked <period>.xlsx
```

## 4. The figures file

`mtd_figures.py` reads the worked-out workbook's `Return` and `Inputs` sheets, checks the figures, and writes `<period>-figures.json` and `<period>-figures.csv` beside it:

```sh
python3 mtd_figures.py worked/<period>.xlsx <period>
```

It prints the figures, or every problem. On a problem it writes nothing.

```python
"""Writes the figures file, JSON and CSV, from a worked-out workbook's Return and Inputs sheets, and checks it.

Run with: python3 mtd_figures.py <workbook.xlsx> <period>

Writes <period>-figures.json and <period>-figures.csv beside the workbook. Prints the figures and every problem, as
JSON. Exit code 1 when a figure is not worked out yet, or a check fails; nothing is written then.
"""
import csv, json, sys
from datetime import date, datetime, timedelta
from decimal import Decimal
from pathlib import Path

VAT_FIELDS = ["vatDueSales", "vatDueAcquisitions", "totalVatDue", "vatReclaimedCurrPeriod", "netVatDue",
              "totalValueSalesExVAT", "totalValuePurchasesExVAT", "totalValueGoodsSuppliedExVAT", "totalAcquisitionsExVAT"]
WHOLE = VAT_FIELDS[5:]
# HMRC's limit for consolidated expenses: the VAT registration threshold, from April 2024. Recheck each April.
CONSOLIDATED_LIMIT = Decimal(90000)
# Income that counts towards the limit, for each Income Tax return.
INCOME = {"self-employment": ["periodIncome.turnover", "periodIncome.other"],
          "uk-property": ["ukProperty.income.periodAmount", "ukProperty.income.premiumsOfLeaseGrant", "ukProperty.income.reversePremiums",
                          "ukProperty.income.otherIncome", "ukProperty.income.rentARoom.rentsReceived"]}
# UK property expenses HMRC allows beside consolidatedExpenses.
BESIDE_CONSOLIDATED = {"ukProperty.expenses.residentialFinancialCost", "ukProperty.expenses.residentialFinancialCostsCarriedForward",
                       "ukProperty.expenses.rentARoom.amountClaimed"}
# The quarter ends an Income Tax update may run to, as (month, day): standard quarters from 6 April, calendar quarters from 1 April.
STANDARD_ENDS = {(7, 5), (10, 5), (1, 5), (4, 5)}
CALENDAR_ENDS = {(6, 30), (9, 30), (12, 31), (3, 31)}


def day(value):
    if isinstance(value, (datetime, date)):
        return value.strftime("%Y-%m-%d")
    return (date(1899, 12, 30) + timedelta(days=int(value))).isoformat()


def period_key(value):
    """The period key as text. A key of digits only, such as 0418, read back as a number gets its leading zeros again."""
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    return str(value).zfill(4) if isinstance(value, int) else str(value or "")


def problems_of(kind, start, end, money, key=""):
    """Every problem with a return's figures. start and end are YYYY-MM-DD, money maps each field to a Decimal."""
    problems = []
    if kind == "vat":
        if len(key) != 4:
            problems.append("periodKey: give the 4-character period key from the bridging software or HMRC account.")
        if money["totalVatDue"] != money["vatDueSales"] + money["vatDueAcquisitions"]:
            problems.append("totalVatDue is not vatDueSales plus vatDueAcquisitions.")
        if money["netVatDue"] < 0 or money["netVatDue"] != abs(money["totalVatDue"] - money["vatReclaimedCurrPeriod"]):
            problems.append("netVatDue is not the difference between totalVatDue and vatReclaimedCurrPeriod.")
        problems += [f"{f} has pence." for f in WHOLE if money[f] != money[f].to_integral_value()]
        return problems
    s, e = date.fromisoformat(start), date.fromisoformat(end)
    tax_year = s.year
    standard = (s.month, s.day) == (4, 6)
    calendar = (s.month, s.day) == (4, 1)
    if not (standard or calendar):
        problems.append(f"The update starts {start}: it starts on 6 April, or 1 April for calendar quarters.")
    elif (e.month, e.day) not in (STANDARD_ENDS if standard else CALENDAR_ENDS):
        ends = "5 July, 5 October, 5 January or 5 April" if standard else "30 June, 30 September, 31 December or 31 March"
        problems.append(f"The update ends {end}: from {start} it ends on a quarter end, {ends}.")
    elif not (s < e <= date(tax_year + 1, 4, 5)):
        problems.append(f"The update ends {end}, outside the tax year that starts {start}.")
    given = {f for f, v in money.items() if v != 0}
    consolidated = [f for f in given if f.endswith("consolidatedExpenses")]
    if consolidated:
        if kind == "self-employment":
            beside = [f for f in given if f.startswith(("periodExpenses.", "periodDisallowableExpenses.")) and f not in consolidated]
        else:
            beside = [f for f in given if f.startswith("ukProperty.expenses.") and f not in consolidated and f not in BESIDE_CONSOLIDATED]
        if beside:
            problems.append(f"consolidatedExpenses is given with {', '.join(sorted(beside))}: map every expense to one or the other.")
        income = sum((money.get(f, Decimal(0)) for f in INCOME[kind]), Decimal(0))
        if income >= CONSOLIDATED_LIMIT:
            problems.append(f"consolidatedExpenses is used, but income so far is £{income:,.2f}, at or over HMRC's £{CONSOLIDATED_LIMIT:,.0f} limit: map each expense to its own field.")
    return problems


def main(book, period):
    from openpyxl import load_workbook
    wb = load_workbook(book, data_only=True)
    inputs = {r[0]: r[1] for r in wb["Inputs"].iter_rows(min_row=2, values_only=True) if r[0]}
    rows = [r[:3] for r in wb["Return"].iter_rows(min_row=2, values_only=True) if r[0]]
    blank = [f for f, v, _ in rows if v is None]
    if blank:
        print(json.dumps({"problems": [f"{len(blank)} figures are not worked out yet: open the workbook in a spreadsheet program and save it, then run this again."]}))
        return 1
    problems = [f"{f}: {c}" for f, _, c in rows if c is not None and not str(c).startswith("OK")]
    money = {f: Decimal(str(v)).quantize(Decimal("0.01")) for f, v, _ in rows if f in VAT_FIELDS or "." in f}
    kind = inputs["Return"]
    start, end = day(inputs["Period start"]), day(inputs["Period end"])
    key = period_key(inputs.get("Period key"))
    problems += problems_of(kind, start, end, money, key)
    if kind == "vat":
        out = {"periodKey": key}
        out.update({f: int(money[f]) if f in WHOLE else float(money[f]) for f in VAT_FIELDS})
        out["finalised"] = True
        flat = list(out.items())
    else:
        given = {f: v for f, v in money.items() if v != 0}
        out = {"periodDates": {"periodStartDate": start, "periodEndDate": end}} if kind == "self-employment" else {"fromDate": start, "toDate": end}
        for f, v in given.items():
            node, *path, leaf = f.split(".")
            at = out.setdefault(node, {})
            for p in path:
                at = at.setdefault(p, {})
            at[leaf] = float(v)
        flat = [("periodStartDate" if kind == "self-employment" else "fromDate", start),
                ("periodEndDate" if kind == "self-employment" else "toDate", end)] + [(f, float(v)) for f, v in given.items()]
    if problems:
        print(json.dumps({"problems": problems}, indent=1))
        return 1
    folder = Path(book).parent
    (folder / f"{period}-figures.json").write_text(json.dumps(out, indent=2) + "\n")
    with open(folder / f"{period}-figures.csv", "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["field", "value"])
        w.writerows([(k, "true" if v is True else f"{v:.2f}" if isinstance(v, float) else v) for k, v in flat])
    print(json.dumps({"figures": out, "files": [f"{period}-figures.json", f"{period}-figures.csv"]}, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:]))
```
