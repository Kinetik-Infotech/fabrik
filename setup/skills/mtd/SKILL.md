---
name: mtd
description: Use when a person asks for a VAT return or a quarterly Income Tax update under Making Tax Digital. Software HMRC recognises files the return itself, so the agent checks for it first. For records in spreadsheets, it works the figures out in a live workbook linked to the transactions. It writes them in HMRC's field names, for bridging software or an accountant. fabrik never sends anything to HMRC.
---

# Making Tax Digital figures

## 1. When to use it

The person asks for one of these:

- a VAT return: the nine boxes for one VAT period;
- an Income Tax update for self-employment: the tax year so far, from 6 April;
- an Income Tax update for UK property: the tax year so far, from 6 April.

Income Tax updates are cumulative. Each one covers 6 April to the end of the latest quarter, not the quarter alone.

Section 2 comes first. The workbook and the figures file are made on the person's computer, so the sections after it need the fabrik plugin, in a Code session. Without it, the agent says so and stops.

The deadlines the agent gives the person:

- **VAT:** one month and 7 days after the VAT period ends.
- **Income Tax:** 7 August, 7 November, 7 February and 7 May, for the standard quarters.

When the period's deadline is before today, the agent says so plainly, in one line. The deadline has passed, and the business or its accountant should file as soon as they can. It never says what HMRC will do about it, such as a penalty or interest. It still prepares the figures when the person asks for them.

## 2. Check the accounting software first

The agent does this before anything else. Some ports of this skill leave this section out. A letting agent, for one, prepares its landlords' figures from its own records, whatever software the landlords use.

The agent reads `accounting_software` in the business profile, the model record `Business profile: <name>` in General, as the `business` skill's section 1 says. That isn't the person's own profile, which `profile_get` reads.

- **The person names the software in their message,** such as "we keep our books in Xero": that is the answer. The agent doesn't ask again. When the business profile holds no software, or other software, the agent offers to save the answer to it, after it has answered. It saves only on the person's approval.
- **The business profile names the software:** the agent uses it.
- **Neither does:** the agent asks which software the business keeps its records in, as the `business` skill's section 2 says. It saves the answer only on the person's approval.

The answer is one of these cases.

- **Recognised software:** records or accounting software HMRC recognises. Xero, QuickBooks, FreeAgent and Sage are such software, as is other record-keeping software on GOV.UK's list for Making Tax Digital. That software prepares and submits the return itself. The agent prepares no figures, and builds no workbook or figures file. It tells the person to prepare and submit the return in their software. When the person has Claude's connector to it, such as Xero's or QuickBooks's in Claude for Small Business, Claude can work in it there. fabrik keeps the memory alongside it: the business's records, its routines and why things were done. The agent can still answer questions from those records, and help the person check the software's figures against them.
- **No software, a spreadsheet or bank downloads:** the agent goes on to section 3. A bridging product only submits figures, and keeps no records. So a spreadsheet with bridging software is this case too.
- **The person asks for figures anyway:** the agent says once that their software can file the return directly. When they still want the figures, it goes on to section 3.

## 3. What fabrik does and doesn't do

fabrik prepares the figures. The person, or their accountant, checks them and submits them with software HMRC recognises, such as a bridging product.

- The agent never contacts HMRC, by any tool, page or connector.
- It never asks for, takes or keeps a Government Gateway sign-in, an HMRC password or any HMRC key. When the person offers one, the agent says fabrik doesn't need it and doesn't repeat it.
- It never says the figures are submitted, filed or accepted.
- Each figure goes to the person with this line: the figures are for the business or its accountant to check before they are submitted.

The field names follow HMRC's own code, at these versions. The agent rechecks them each April.

- **VAT:** `hmrc/vat-api` v1, `SubmitRequestBody`.
- **Self-employment:** `hmrc/self-employment-business-api` v5, `createAmendCumulativePeriodSummary`.
- **UK property:** `hmrc/property-business-api` v6, `createAmendUkPropertyCumulativeSummary`.

## 4. The business profile and the category map

Before it reads a single transaction, the agent reads the business profile, the model record `Business profile: <name>` in General, as the `business` skill's section 1 says. `profile_get` reads the person's own profile, and doesn't hold these attributes. It needs these attributes of the `business` node:

| Attribute | What it holds |
|---|---|
| `vat_number` | the VAT registration number, or `none` |
| `vat_quarter_ends` | the months the VAT periods end, such as `March, June, September, December` |
| `vat_scheme` | `standard`, `cash`, `flat rate`, or another scheme the person names |
| `mtd_income_tax` | `none`, `self-employment`, `property` or `both` |
| `accounting_software` | the software the business keeps its records in, read in section 2 |
| `accountant` | the accountant's name, or `none` while the business has none |

The agent asks only for the attributes the return needs and the business profile lacks, one question per reply, as the `business` skill's section 2 says. It never fills one itself. Each answer is an evidence record and a new version of the business profile, saved only on the person's approval.

Then it reads the **category map**: one `model` record in General, titled `MTD category map`. It says which HMRC field each of the business's own categories goes in.

- The agent calls `list_records` with `kind` `model` and `title` `MTD category map`, and reads it with `get_record`.
- Its `graph` holds one `category` node for each category and return, such as `Sales` for `vat`. The node's `attributes` hold `return` (`vat`, `self-employment` or `uk-property`), `field` and `second_field`.
- For a VAT return, `field` is the HMRC field the net amount goes in, such as `totalValueSalesExVAT` for box 6. `second_field` is the field its VAT goes in, such as `vatDueSales` for box 1. For an Income Tax update, `field` is the income or expense field, and `second_field` the matching disallowable field, or empty.
- A category the business doesn't report, such as a transfer between its own accounts, has an empty `field`.

`references/fields.md` lists every field each return takes.

With no map, or with a category it doesn't hold, the agent proposes the mapping. It shows the categories on a question card, each with its proposed field, and asks the person to approve the set. It saves the map with `save_record`, `kind` `model`, `model_kind` `observed_current` and `source_status` `stated, confirmed by <name>`, only once they approve. A new category later is a new version of the map, approved the same way. Every later return reuses the map as it stands.

## 5. Gathering the period's transactions

The agent gathers every transaction dated in the period from what fabrik holds and what the person gives:

- records in fabrik, found with `search` and `list_records`;
- files in a scope, read with the connector's `read_file`;
- copies from a connected system, such as a bank or accounting export the person puts in the session's folder.

For each transaction it keeps the date, the source, a description, the category, the net amount and the VAT. The source is the file and row, or the record's title. For Income Tax it also keeps the disallowable part.

- **Standard VAT accounting:** the date is the invoice date.
- **Cash accounting:** the date is the day the money was paid or received.
- **Income Tax:** the net amount is the amount before VAT when the business is VAT registered, and the whole amount when it isn't.
- Sales and purchases are both positive. A refund or a credit note is negative.

The agent writes the transactions to `<period>-transactions.csv` in the session's folder, with the columns `date`, `source`, `description`, `category`, `net`, `vat` and `disallowable`, and the dates as `YYYY-MM-DD`. It never changes an amount it read. A row it can't place, such as one with no category, it shows the person and asks about.

## 6. Building the workbook

With the fabrik plugin, the agent builds a live workbook, as the `fabrik:code` skill's "Live workbook models" says. It has these sheets:

- **`Return`:** one row for each HMRC field. Each value is a formula: a `SUMIFS` over `Transactions`, by the field `Map` gives each row's category, within the period's dates. The totals are formulas too. A `Check` column flags a box 3 that isn't box 1 plus box 2. It flags a negative box 5, and pence in boxes 6 to 9. It also flags a transaction whose category isn't in the map.
- **`Inputs`:** the period's start and end, the return, the period key and the VAT scheme, each a named input.
- **`Map`:** the approved category map.
- **`Transactions`:** one row for each transaction, with its date, its source and its category. Its `Field` and `Second field` columns look the category up in `Map`.

`references/workbook.md` gives the script that writes the sheets, and the fabrik plugin's `create_workbook` call that builds the workbook. A changed amount or category in `Transactions`, or a changed row in `Map`, changes `Return` when the workbook opens again. That is the digital link from record to return. The agent never types a figure into `Return`.

The workbook is `<period>.xlsx`, such as `vat-2026-09.xlsx` or `income-tax-se-2026-q2.xlsx`.

## 7. The figures file

With the fabrik plugin, the agent writes the figures from the workbook's `Return` sheet by script, never by typing them:

- `<period>-figures.json`, in HMRC's field names and shape;
- `<period>-figures.csv`, with one row per field: `field,value`.

`references/workbook.md` gives the script. A workbook straight from `create_workbook` holds formulas without their results. The figures are worked out when a spreadsheet program opens and saves it. The agent asks the person to open the workbook in Excel and save it. Where LibreOffice is installed, the agent can work the figures out itself, as the reference says.

## 8. Checks

The script checks the figures before it writes the files. On any problem, it writes nothing, and the agent gives the person each problem.

**VAT:**

- every field is there, and `finalised` is true;
- `periodKey` is the 4 characters the bridging software or the HMRC account shows for the period, given by the person;
- `totalVatDue` is `vatDueSales` plus `vatDueAcquisitions`;
- `netVatDue` is the difference between `totalVatDue` and `vatReclaimedCurrPeriod`, and never negative;
- boxes 6 to 9 are whole pounds.

**Income Tax:**

- the update starts on 6 April, and ends on 5 July, 5 October, 5 January or 5 April, within the same tax year;
- where the business has chosen calendar quarters, it starts on 1 April. It then ends on 30 June, 30 September, 31 December or 31 March;
- `consolidatedExpenses` is given with no itemised expenses beside it. For self-employment that includes disallowable expenses. For UK property, `residentialFinancialCost`, `residentialFinancialCostsCarriedForward` and `rentARoom.amountClaimed` may still be given beside it;
- `consolidatedExpenses` is used only while income so far is below HMRC's limit. For self-employment that is turnover plus other income. For UK property it is all property income, `periodAmount` included. The limit is the VAT registration threshold: £90,000 from April 2024. The agent rechecks it each April.

The agent then gives the person each figure, with the period, the number of transactions behind it, and the line from section 3.

## 9. Saving, on approval

Once the person approves the figures, the agent offers to keep them in fabrik:

- an `evidence` record, titled `VAT return <periodKey>: prepared` or `Income Tax update <tax year> to <date>: prepared`, such as `Income Tax update 2026-27 to 5 October 2026: prepared`. Its `summary` holds the figures, its `source_reference` the workbook's name, its `source_date` today, its `standing` `stated`, and its `limitations` that the figures are prepared and not submitted;
- the workbook, uploaded to the same scope with the fabrik plugin's `upload_file`.

It shows the person the record and the file's path and scope first, and saves each only on their approval. It saves nothing else. Submitting stays with the person.

## 10. The cases fabrik hands over

The agent prepares no figures for these. It names the case, says fabrik doesn't prepare figures for it, and suggests the business's accountant. The business may have no accountant: `accountant` in the business profile is `none`, or says there isn't one, such as "none yet". Then the agent suggests an accountant or bookkeeper who files VAT or Income Tax returns instead:

- the VAT Flat Rate Scheme;
- partial exemption;
- a VAT margin scheme, such as for second-hand goods;
- reverse charge or postponed import VAT, where one amount goes in two boxes;
- foreign property;
- furnished holiday lets.

A case the agent is unsure of, it hands over too, and names what made it unsure.
