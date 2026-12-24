import {
  getQuickbooksTransactionList,
  DEFAULT_MAX_ROWS,
  MAX_ROWS_LIMIT,
  TRANSACTION_LIST_COLUMNS,
} from "../handlers/get-quickbooks-transaction-list.handler.js";
import { ToolDefinition } from "../types/tool-definition.js";
import { z } from "zod";

const DATE_MACROS = [
  "Today", "Yesterday", "This Week", "Last Week", "This Week-to-date", "Last Week-to-date", "Next Week",
  "Next 4 Weeks", "This Month", "Last Month", "This Month-to-date", "Last Month-to-date", "Next Month",
  "This Fiscal Quarter", "Last Fiscal Quarter", "This Fiscal Quarter-to-date", "Last Fiscal Quarter-to-date",
  "Next Fiscal Quarter", "This Fiscal Year", "Last Fiscal Year", "This Fiscal Year-to-date",
  "Last Fiscal Year-to-date", "Next Fiscal Year", "This Calendar Quarter", "This Calendar Quarter-to-date",
  "Last Calendar Quarter", "Last Calendar Quarter-to-date", "Next Calendar Quarter", "This Calendar Year",
  "This Calendar Year-to-date", "Last Calendar Year", "Last Calendar Year-to-date", "Next Calendar Year",
] as const;

const TRANSACTION_TYPES = [
  "CreditCardCharge", "Check", "Invoice", "ReceivePayment", "JournalEntry", "Bill", "CreditCardCredit",
  "VendorCredit", "Credit", "BillPaymentCheck", "BillPaymentCreditCard", "Charge", "Transfer", "Deposit",
  "Statement", "BillableCharge", "TimeActivity", "CashPurchase", "SalesReceipt", "CreditMemo",
  "CreditRefund", "Estimate", "InventoryQuantityAdjustment", "PurchaseOrder", "GlobalTaxPayment",
  "GlobalTaxAdjustment", "Service Tax Refund", "Service Tax Gross Adjustment", "Service Tax Reversal",
  "Service Tax Defer", "Service Tax Partial Utilisation",
] as const;

const GROUP_BY = [
  "Name", "Account", "Transaction Type", "Customer", "Vendor", "Employee", "Location", "Payment Method",
  "Day", "Week", "Month", "Quarter", "Year", "Fiscal Year", "Fiscal Quarter", "None",
] as const;

const SOURCE_ACCOUNT_TYPES = [
  "AccountsPayable", "AccountsReceivable", "Bank", "CostOfGoodsSold", "CreditCard", "Equity", "Expense",
  "FixedAsset", "Income", "LongTermLiability", "NonPosting", "OtherAsset", "OtherCurrentAsset",
  "OtherCurrentLiability", "OtherExpense", "OtherIncome",
] as const;

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const idList = z.string().regex(/^\d+(,\d+)*$/, "Use one ID or comma separated IDs");

const toolName = "get_transaction_list";
const toolDescription =
  "List transactions in the QuickBooks Online register (TransactionList report) as flat rows, including cleared " +
  "status (is_cleared) and online banking status (olb_status), for comparison with a bank feed. Read only. " +
  "It does not return bank feed lines still waiting in For Review. Check truncated, missing_columns and " +
  "account_filter in the result before relying on it.";
const toolSchema = z.object({
  start_date: date.optional().describe("Start date (YYYY-MM-DD)"),
  end_date: date.optional().describe("End date (YYYY-MM-DD)"),
  date_macro: z.enum(DATE_MACROS).optional().describe("Predefined date range, instead of start_date and end_date"),
  transaction_type: z.enum(TRANSACTION_TYPES).optional().describe("Filter by transaction type"),
  account: idList.optional().describe(
    "Account ID(s), comma separated; include subaccount IDs. Intuit does not document this filter for this report, so rows that clearly belong to other accounts are also removed here"
  ),
  source_account_type: z.enum(SOURCE_ACCOUNT_TYPES).optional().describe("Filter by source account type"),
  cleared: z.enum(["Cleared", "Uncleared", "Reconciled", "Deposited"]).optional().describe("Filter by cleared status"),
  columns: z.array(z.enum(TRANSACTION_LIST_COLUMNS)).min(1).optional().describe(
    "Columns to return. Default: tx_date, txn_type, doc_num, name, memo, account_name, other_account, subt_nat_amount, is_cleared, olb_status"
  ),
  sort_by: z.enum(TRANSACTION_LIST_COLUMNS).optional().describe("Column to sort by"),
  sort_order: z.enum(["ascend", "descend"]).optional().describe("Sort direction"),
  group_by: z.enum(GROUP_BY).optional().describe("Group rows; each row then carries a group field"),
  accounting_method: z.enum(["Cash", "Accrual"]).optional().describe("Accounting method (not documented by Intuit for this report, may be ignored)"),
  customer: idList.optional().describe("Filter by customer ID(s)"),
  vendor: idList.optional().describe("Filter by vendor ID(s)"),
  department: idList.optional().describe("Filter by department ID(s)"),
  max_rows: z.number().int().min(1).max(MAX_ROWS_LIMIT).optional().describe(`Row cap (default ${DEFAULT_MAX_ROWS})`),
});

const toolHandler = async ({ params }: any) => {
  const response = await getQuickbooksTransactionList(params);
  if (response.isError) return { content: [{ type: "text" as const, text: `Error: ${response.error}` }] };
  const title = response.result!.truncated ? "Transaction List Report (TRUNCATED):" : "Transaction List Report:";
  return { content: [{ type: "text" as const, text: title }, { type: "text" as const, text: JSON.stringify(response.result) }] };
};

export const GetTransactionListTool: ToolDefinition<typeof toolSchema> = { name: toolName, description: toolDescription, schema: toolSchema, handler: toolHandler };
