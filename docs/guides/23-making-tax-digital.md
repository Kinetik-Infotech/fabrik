<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Making Tax Digital

<!-- Also called: tax; vat; vat return; mtd; hmrc; income tax; self assessment; quarterly update -->


fabrik prepares Making Tax Digital figures for businesses that keep their records in spreadsheets or bank downloads, and have no accounting software. It works them out from your own records and files. You, or your accountant, check them and submit them to HMRC. fabrik never contacts HMRC, and never needs your HMRC sign-in.

## If you use accounting software

If your business is on Xero, QuickBooks, FreeAgent or Sage, you file through that software. It keeps your records, and prepares and submits the return itself, as does other record-keeping software on GOV.UK's list. Claude asks you to file there, and prepares no figures.

Bridging software is different: it only submits figures. If you keep your records in a spreadsheet and file with bridging software, fabrik prepares your figures.

Claude can work in your software through its own connector, such as those in Claude for Small Business. fabrik keeps the memory alongside it: your business's records, your routines, and why things were done. So Claude can still answer questions from what fabrik holds, and help you check your software's figures against your records.

If you still want fabrik's figures, say so, and Claude prepares them.

## What fabrik prepares

- **A VAT return:** the nine boxes for one VAT period, standard or cash accounting.
- **An Income Tax update for self-employment:** your income and expenses for the tax year so far, from 6 April.
- **An Income Tax update for UK property:** your rents and property expenses for the tax year so far, from 6 April.

Say "Prepare my VAT return for the quarter ending 30 September", or "Prepare my Income Tax update for self-employment to 5 October".

## What you get

- **A workbook:** an Excel file with your transactions, your categories and the return. Each figure on the return is a formula that adds up the transactions behind it. Change a transaction, and the return changes when you open the workbook again. That keeps HMRC's digital link from your records to your return.
- **A figures file:** the same figures with HMRC's own field names, ready for your bridging software or your accountant. It comes as JSON, and as CSV with one figure per line.

## Before your first return

Claude asks for what it needs and doesn't know yet, one question at a time:

- the software you keep your records in, if any;
- your VAT number, the months your VAT periods end, and your VAT scheme;
- whether you report self-employment, property or both for Income Tax;
- the software you submit with, and your accountant, if you have one.

It then proposes the HMRC box or field for each of your own categories. Sales might go in box 6, and their VAT in box 1. You approve that once, and every later return uses it. A new category is shown to you before it's used.

## Submitting

Submit the figures with software HMRC recognises, such as a bridging product that reads a spreadsheet or a CSV. Your accountant can submit them for you. fabrik can't submit them, because only software HMRC has approved may do that.

Check the figures before you submit them. They're only as right as your records and your categories.

## Deadlines

- **VAT:** one month and 7 days after your VAT period ends.
- **Income Tax:** 7 August, 7 November, 7 February and 7 May.

## What fabrik leaves to your accountant

fabrik prepares no figures for the VAT Flat Rate Scheme, partial exemption, margin schemes, reverse charge, postponed import VAT, foreign property or furnished holiday lets. Claude names the case and leaves it with you or your accountant.

## Keeping a copy

Once you approve the figures, Claude can save a note of them in fabrik and upload the workbook beside it. It asks you first.
