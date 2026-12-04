# The fields each return takes

These are HMRC's own names, from the versions the skill's section 3 names. A category map's `field` and `second_field` hold one of them. An Income Tax field is written as its path, such as `periodExpenses.adminCosts`, and the figures script builds the JSON's shape from the path.

## VAT return

| Box | Field | What goes in it |
|---|---|---|
| 1 | `vatDueSales` | VAT due on sales and other outputs |
| 2 | `vatDueAcquisitions` | VAT due on goods brought into Northern Ireland from the EU |
| 3 | `totalVatDue` | box 1 plus box 2, a formula |
| 4 | `vatReclaimedCurrPeriod` | VAT reclaimed on purchases and other inputs |
| 5 | `netVatDue` | the difference between box 3 and box 4, never negative, a formula |
| 6 | `totalValueSalesExVAT` | sales before VAT, whole pounds |
| 7 | `totalValuePurchasesExVAT` | purchases before VAT, whole pounds |
| 8 | `totalValueGoodsSuppliedExVAT` | goods supplied from Northern Ireland to the EU, before VAT, whole pounds |
| 9 | `totalAcquisitionsExVAT` | goods brought into Northern Ireland from the EU, before VAT, whole pounds |

The file also holds `periodKey`, from the Inputs sheet, and `finalised`, always true. A sales category maps `field` to box 6 and `second_field` to box 1. A purchase category maps `field` to box 7 and `second_field` to box 4. Zero-rated and exempt sales go in box 6 with no VAT.

## Income Tax: self-employment

The file holds `periodDates.periodStartDate` and `periodDates.periodEndDate`, from the Inputs sheet.

**Income:** `periodIncome.turnover`, `periodIncome.other` and `periodIncome.taxTakenOffTradingIncome`.

**Expenses:** `periodExpenses.` followed by one of `costOfGoods`, `paymentsToSubcontractors`, `wagesAndStaffCosts`, `carVanTravelExpenses`, `premisesRunningCosts`, `maintenanceCosts`, `adminCosts`, `businessEntertainmentCosts`, `advertisingCosts`, `interestOnBankOtherLoans`, `financeCharges`, `irrecoverableDebts`, `professionalFees`, `depreciation` and `otherExpenses`. Or `periodExpenses.consolidatedExpenses` alone, with no other expense or disallowable expense, below HMRC's limit.

**Disallowable expenses:** `periodDisallowableExpenses.` followed by the expense's name and `Disallowable`, such as `periodDisallowableExpenses.adminCostsDisallowable`. An expense category's `second_field` is its disallowable field, and the Disallowable column holds the part of each amount that is disallowable.

## Income Tax: UK property

The file holds `fromDate` and `toDate`, from the Inputs sheet.

**Income:** `ukProperty.income.` followed by one of `periodAmount`, `premiumsOfLeaseGrant`, `reversePremiums`, `otherIncome` and `taxDeducted`, or `ukProperty.income.rentARoom.rentsReceived`.

**Expenses:** `ukProperty.expenses.` followed by one of `premisesRunningCosts`, `repairsAndMaintenance`, `financialCosts`, `professionalFees`, `costOfServices`, `travelCosts`, `other`, `residentialFinancialCost` and `residentialFinancialCostsCarriedForward`, or `ukProperty.expenses.rentARoom.amountClaimed`. Or `ukProperty.expenses.consolidatedExpenses`, below HMRC's limit, with only `residentialFinancialCost`, `residentialFinancialCostsCarriedForward` and `rentARoom.amountClaimed` beside it.

UK property has no disallowable fields: a property category's `second_field` is empty.
