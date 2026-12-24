import { QuickbooksClient } from "../clients/quickbooks-client.js";
import { ToolResponse } from "../types/tool-response.js";
import { formatError } from "../helpers/format-error.js";

// Values from Intuit's TransactionList report reference. subt_nat_amount is the
// one exception: Intuit lists it for GeneralLedger, and the TransactionList
// sample shows the multicurrency variant subt_nat_home_amount.
export const TRANSACTION_LIST_COLUMNS = [
  "account_name", "create_by", "create_date", "cust_msg", "dept_name", "doc_num", "due_date",
  "extra_doc_num", "inv_date", "is_adj", "is_ap_paid", "is_ar_paid", "is_cleared", "is_no_post",
  "last_mod_by", "last_mod_date", "memo", "name", "olb_status", "other_account", "pmt_mthd",
  "printed", "sales_cust1", "sales_cust2", "sales_cust3", "ship_via", "subt_nat_amount",
  "subt_nat_home_amount", "term_name", "tracking_num", "tx_date", "txn_type",
] as const;

export const DEFAULT_TRANSACTION_LIST_COLUMNS: TransactionListColumn[] = [
  "tx_date", "txn_type", "doc_num", "name", "memo", "account_name", "other_account",
  "subt_nat_amount", "is_cleared", "olb_status",
];

export const DEFAULT_MAX_ROWS = 200;
export const MAX_ROWS_LIMIT = 1000;
const MAX_VALUE_LENGTH = 200;

export type TransactionListColumn = (typeof TRANSACTION_LIST_COLUMNS)[number];

export interface TransactionListOptions {
  start_date?: string;
  end_date?: string;
  date_macro?: string;
  transaction_type?: string;
  account?: string;
  cleared?: "Cleared" | "Uncleared" | "Reconciled" | "Deposited";
  columns?: TransactionListColumn[];
  sort_by?: TransactionListColumn;
  sort_order?: "ascend" | "descend";
  group_by?: string;
  accounting_method?: "Cash" | "Accrual";
  customer?: string;
  vendor?: string;
  department?: string;
  source_account_type?: string;
  max_rows?: number;
}

export type TransactionListRow = Record<string, string | boolean>;

export interface TransactionListResult {
  report: "TransactionList";
  start_period?: string;
  end_period?: string;
  currency?: string;
  columns: string[];
  missing_columns: string[];
  total_rows: number;
  returned_rows: number;
  truncated: boolean;
  truncation_note?: string;
  account_filter?: { requested: string[]; excluded_rows: number; unverified_rows: number };
  rows: TransactionListRow[];
}

// Name of the id that QuickBooks attaches to a cell. The id on the transaction
// type cell is the transaction's own Id.
const ID_KEYS: Record<string, string> = {
  txn_type: "txn_id",
  name: "name_id",
  account_name: "account_id",
  other_account: "other_account_id",
  dept_name: "dept_id",
};

function columnKeys(report: any): string[] {
  return (report?.Columns?.Column ?? []).map(
    (column: any, index: number) =>
      column.MetaData?.find((meta: any) => meta.Name === "ColKey")?.Value ||
      column.ColType ||
      column.ColTitle ||
      `column_${index}`
  );
}

function flattenCells(cells: any[], keys: string[], group: string[]): TransactionListRow {
  const row: TransactionListRow = {};
  if (group.length) row.group = group.join(" > ");
  cells.forEach((cell, index) => {
    const key = keys[index] ?? `column_${index}`;
    const value = String(cell.value ?? "");
    if (value) row[key] = value.length > MAX_VALUE_LENGTH ? `${value.slice(0, MAX_VALUE_LENGTH)}...` : value;
    if (cell.id) row[ID_KEYS[key] ?? `${key}_id`] = String(cell.id);
  });
  return row;
}

// Report rows nest: a section has a Header, child Rows and a Summary. Only the
// leaf data rows are kept, each tagged with the section path it came from.
function collectRows(rows: any[] | undefined, keys: string[], group: string[], out: TransactionListRow[]): void {
  for (const row of rows ?? []) {
    if (row.Rows) {
      const label = row.Header?.ColData?.[0]?.value;
      collectRows(row.Rows.Row, keys, label ? [...group, label] : group, out);
    } else if (row.ColData) {
      out.push(flattenCells(row.ColData, keys, group));
    }
  }
}

// Intuit does not list an account parameter for TransactionList, so the API may
// ignore it. Drop a row only when both of its accounts are known and neither was
// requested. Keep split and partial rows, marked as unverified.
function applyAccountFilter(rows: TransactionListRow[], requested: string[]) {
  const wanted = new Set(requested);
  const kept: TransactionListRow[] = [];
  let unverified = 0;
  for (const row of rows) {
    const own = row.account_id as string | undefined;
    const other = row.other_account_id as string | undefined;
    if ((own && wanted.has(own)) || (other && wanted.has(other))) {
      kept.push(row);
    } else if (!own || !other) {
      unverified += 1;
      kept.push({ ...row, account_unverified: true });
    }
  }
  return {
    kept,
    summary: { requested, excluded_rows: rows.length - kept.length, unverified_rows: unverified },
  };
}

export function shapeTransactionList(report: any, options: TransactionListOptions): TransactionListResult {
  const keys = columnKeys(report);
  let rows: TransactionListRow[] = [];
  collectRows(report?.Rows?.Row, keys, [], rows);

  let accountFilter: TransactionListResult["account_filter"];
  if (options.account) {
    const filtered = applyAccountFilter(rows, options.account.split(","));
    rows = filtered.kept;
    accountFilter = filtered.summary;
  }

  const maxRows = Math.min(options.max_rows ?? DEFAULT_MAX_ROWS, MAX_ROWS_LIMIT);
  const returned = rows.slice(0, maxRows);
  const truncated = rows.length > returned.length;

  return {
    report: "TransactionList",
    start_period: report?.Header?.StartPeriod,
    end_period: report?.Header?.EndPeriod,
    currency: report?.Header?.Currency,
    columns: keys,
    missing_columns: (options.columns ?? DEFAULT_TRANSACTION_LIST_COLUMNS).filter((c) => !keys.includes(c)),
    total_rows: rows.length,
    returned_rows: returned.length,
    truncated,
    truncation_note: truncated
      ? `TRUNCATED: showing ${returned.length} of ${rows.length} rows. Narrow the dates or filters, or raise max_rows (at most ${MAX_ROWS_LIMIT}).`
      : undefined,
    account_filter: accountFilter,
    rows: returned,
  };
}

export async function getQuickbooksTransactionList(options: TransactionListOptions): Promise<ToolResponse<TransactionListResult>> {
  try {
    if (options.date_macro && (options.start_date || options.end_date)) {
      return { result: null, isError: true, error: "Use either date_macro or start_date/end_date, not both." };
    }

    const quickbooks = await QuickbooksClient.getInstance();
    const params: Record<string, any> = {};
    if (options.start_date) params.start_date = options.start_date;
    if (options.end_date) params.end_date = options.end_date;
    if (options.date_macro) params.date_macro = options.date_macro;
    if (options.transaction_type) params.transaction_type = options.transaction_type;
    if (options.account) params.account = options.account;
    if (options.cleared) params.cleared = options.cleared;
    params.columns = (options.columns ?? DEFAULT_TRANSACTION_LIST_COLUMNS).join(",");
    if (options.sort_by) params.sort_by = options.sort_by;
    if (options.sort_order) params.sort_order = options.sort_order;
    if (options.group_by) params.group_by = options.group_by;
    if (options.accounting_method) params.accounting_method = options.accounting_method;
    if (options.customer) params.customer = options.customer;
    if (options.vendor) params.vendor = options.vendor;
    if (options.department) params.department = options.department;
    if (options.source_account_type) params.source_account_type = options.source_account_type;

    return new Promise((resolve) => {
      (quickbooks as any).reportTransactionList(params, (err: any, report: any) => {
        if (err) resolve({ result: null, isError: true, error: formatError(err) });
        else resolve({ result: shapeTransactionList(report, options), isError: false, error: null });
      });
    });
  } catch (error) {
    return { result: null, isError: true, error: formatError(error) };
  }
}
