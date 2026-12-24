import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { mockQuickbooksClient, mockQuickbooksClientClass, mockQuickBooksInstance, resetAllMocks } from '../../mocks/quickbooks.mock';

jest.unstable_mockModule('../../../src/clients/quickbooks-client', () => ({
  quickbooksClient: mockQuickbooksClient,
  QuickbooksClient: mockQuickbooksClientClass,
}));

const { getQuickbooksTransactionList, DEFAULT_TRANSACTION_LIST_COLUMNS } = await import(
  '../../../src/handlers/get-quickbooks-transaction-list.handler'
);
const { GetTransactionListTool } = await import('../../../src/tools/get-transaction-list.tool');

const KEYS = DEFAULT_TRANSACTION_LIST_COLUMNS;
const columns = { Column: KEYS.map((key) => ({ ColTitle: key.toUpperCase(), ColType: key })) };

// One data row. `bank` and `other` are account IDs; an empty `other` is a split.
function row(doc: string, bank = '35', other = '79') {
  return {
    type: 'Data',
    ColData: [
      { value: '2026-10-02' },
      { value: 'Expense', id: `txn-${doc}` },
      { value: doc },
      { value: 'Gusto', id: '7' },
      { value: '' },
      { value: 'Checking', id: bank },
      { value: other ? 'Other' : '-Split-', id: other },
      { value: '-12.50' },
      { value: 'Cleared' },
      { value: 'Matched' },
    ],
  };
}

function reportWith(rows: unknown[]) {
  return {
    Header: { StartPeriod: '2026-10-01', EndPeriod: '2026-10-31', Currency: 'USD' },
    Columns: columns,
    Rows: { Row: rows },
  };
}

function respondWith(report: unknown) {
  mockQuickBooksInstance.reportTransactionList.mockImplementation((_params: any, cb: any) => cb(null, report));
}

const sentParams = () => mockQuickBooksInstance.reportTransactionList.mock.calls[0][0] as Record<string, string>;

describe('getQuickbooksTransactionList', () => {
  beforeEach(() => {
    resetAllMocks();
  });

  it('asks for the reconciliation columns by default and nothing else', async () => {
    respondWith(reportWith([]));

    const result = await getQuickbooksTransactionList({});

    expect(result.isError).toBe(false);
    expect(sentParams()).toEqual({
      columns: 'tx_date,txn_type,doc_num,name,memo,account_name,other_account,subt_nat_amount,is_cleared,olb_status',
    });
  });

  it('maps every option to its query parameter', async () => {
    respondWith(reportWith([]));
    const options = {
      start_date: '2026-10-01',
      end_date: '2026-10-31',
      transaction_type: 'Deposit',
      account: '35,36',
      cleared: 'Uncleared' as const,
      sort_by: 'tx_date' as const,
      sort_order: 'descend' as const,
      group_by: 'Account',
      accounting_method: 'Cash' as const,
      customer: '1',
      vendor: '2',
      department: '3',
      source_account_type: 'Bank',
    };

    await getQuickbooksTransactionList({ ...options, columns: ['tx_date', 'is_cleared'], max_rows: 5 });

    expect(sentParams()).toEqual({ ...options, columns: 'tx_date,is_cleared' });
  });

  it('passes date_macro on its own', async () => {
    respondWith(reportWith([]));

    await getQuickbooksTransactionList({ date_macro: 'Last Month' });

    expect(sentParams().date_macro).toBe('Last Month');
  });

  it.each([{ start_date: '2026-10-01' }, { end_date: '2026-10-31' }])(
    'refuses date_macro together with %p',
    async (dates) => {
      const result = await getQuickbooksTransactionList({ date_macro: 'Today', ...dates });

      expect(result.isError).toBe(true);
      expect(result.error).toContain('not both');
      expect(mockQuickBooksInstance.reportTransactionList).not.toHaveBeenCalled();
    }
  );

  it('flattens nested sections and skips summaries', async () => {
    respondWith(
      reportWith([
        {
          type: 'Section',
          Header: { ColData: [{ value: 'Assets' }] },
          Rows: {
            Row: [
              {
                type: 'Section',
                Header: { ColData: [{ value: 'Checking' }] },
                Rows: { Row: [row('A1')] },
                Summary: { ColData: [{ value: 'Total for Checking' }] },
              },
            ],
          },
        },
        { type: 'Section', Rows: { Row: [row('A2')] } },
        { type: 'Section', Header: { ColData: [{ value: 'Empty' }] }, Rows: {} },
        { type: 'Section', Summary: { ColData: [{ value: 'TOTAL' }] } },
      ])
    );

    const result = (await getQuickbooksTransactionList({})).result!;

    expect(result.start_period).toBe('2026-10-01');
    expect(result.currency).toBe('USD');
    expect(result.missing_columns).toEqual([]);
    expect(result.total_rows).toBe(2);
    expect(result.truncated).toBe(false);
    expect(result.truncation_note).toBeUndefined();
    expect(result.account_filter).toBeUndefined();
    expect(result.rows[0]).toEqual({
      group: 'Assets > Checking',
      tx_date: '2026-10-02',
      txn_type: 'Expense',
      txn_id: 'txn-A1',
      doc_num: 'A1',
      name: 'Gusto',
      name_id: '7',
      account_name: 'Checking',
      account_id: '35',
      other_account: 'Other',
      other_account_id: '79',
      subt_nat_amount: '-12.50',
      is_cleared: 'Cleared',
      olb_status: 'Matched',
    });
    expect(result.rows[1].group).toBeUndefined();
  });

  it('reads column keys from ColKey metadata, then ColType, then ColTitle', async () => {
    respondWith({
      Columns: {
        Column: [
          { ColType: 'Date', MetaData: [{ Name: 'ColKey', Value: 'tx_date' }] },
          { ColType: 'String', MetaData: [{ Name: 'Other', Value: 'x' }] },
          { ColTitle: 'Location' },
          {},
        ],
      },
      Rows: {
        Row: [
          {
            ColData: [
              { value: '2026-10-02' },
              { value: 'x'.repeat(250) },
              { value: 'West', id: '4' },
              {},
              { value: 'extra' },
            ],
          },
        ],
      },
    });

    const result = (await getQuickbooksTransactionList({})).result!;

    expect(result.columns).toEqual(['tx_date', 'String', 'Location', 'column_3']);
    expect(result.missing_columns).toContain('olb_status');
    expect(result.rows[0]).toEqual({
      tx_date: '2026-10-02',
      String: `${'x'.repeat(200)}...`,
      Location: 'West',
      Location_id: '4',
      column_4: 'extra',
    });
  });

  it('copes with a report that has no columns or rows', async () => {
    respondWith({});

    const result = (await getQuickbooksTransactionList({})).result!;

    expect(result.total_rows).toBe(0);
    expect(result.columns).toEqual([]);
    expect(result.rows).toEqual([]);
  });

  it('caps the rows and says so', async () => {
    respondWith(reportWith(Array.from({ length: 205 }, (_, i) => row(`D${i}`))));

    const result = (await getQuickbooksTransactionList({})).result!;

    expect(result.total_rows).toBe(205);
    expect(result.returned_rows).toBe(200);
    expect(result.rows).toHaveLength(200);
    expect(result.truncated).toBe(true);
    expect(result.truncation_note).toContain('TRUNCATED: showing 200 of 205 rows');
  });

  it('never returns more than 1000 rows', async () => {
    respondWith(reportWith(Array.from({ length: 1001 }, (_, i) => row(`D${i}`))));

    const result = (await getQuickbooksTransactionList({ max_rows: 5000 })).result!;

    expect(result.returned_rows).toBe(1000);
    expect(result.truncated).toBe(true);
  });

  it('removes only rows that clearly belong to other accounts', async () => {
    respondWith(
      reportWith([
        row('own'),
        row('transfer-in', '90', '35'),
        row('elsewhere', '90', '91'),
        row('split', '90', ''),
        row('unknown-own', '', '91'),
      ])
    );

    const result = (await getQuickbooksTransactionList({ account: '35' })).result!;

    expect(result.rows.map((r) => r.doc_num)).toEqual(['own', 'transfer-in', 'split', 'unknown-own']);
    expect(result.rows.map((r) => r.account_unverified)).toEqual([undefined, undefined, true, true]);
    expect(result.account_filter).toEqual({ requested: ['35'], excluded_rows: 1, unverified_rows: 2 });
    expect(result.total_rows).toBe(4);
  });

  it('returns the API error', async () => {
    mockQuickBooksInstance.reportTransactionList.mockImplementation((_params: any, cb: any) =>
      cb(new Error('Request failed with status code 400'), null)
    );

    const result = await getQuickbooksTransactionList({});

    expect(result.isError).toBe(true);
    expect(result.error).toContain('status code 400');
  });

  it('returns authentication errors', async () => {
    (mockQuickbooksClientClass.getInstance as any).mockRejectedValue(new Error('Auth failed'));

    const result = await getQuickbooksTransactionList({});

    expect(result.isError).toBe(true);
    expect(result.error).toContain('Auth failed');
  });
});

describe('get_transaction_list tool', () => {
  const call = (params: unknown) => (GetTransactionListTool.handler as any)({ params });

  beforeEach(() => {
    resetAllMocks();
  });

  it('returns compact JSON', async () => {
    respondWith(reportWith([row('A1')]));

    const response = await call({});

    expect(response.content[0].text).toBe('Transaction List Report:');
    expect(response.content[1].text).not.toContain('\n');
    expect(JSON.parse(response.content[1].text).returned_rows).toBe(1);
  });

  it('marks a truncated result in the title', async () => {
    respondWith(reportWith([row('A1'), row('A2')]));

    const response = await call({ max_rows: 1 });

    expect(response.content[0].text).toBe('Transaction List Report (TRUNCATED):');
  });

  it('reports errors', async () => {
    mockQuickBooksInstance.reportTransactionList.mockImplementation((_params: any, cb: any) => cb('boom', null));

    const response = await call({});

    expect(response.content[0].text).toBe('Error: Error: boom');
  });

  it('validates its input', () => {
    const valid = (input: unknown) => GetTransactionListTool.schema.safeParse(input).success;

    expect(valid({ account: '35,36', columns: ['olb_status', 'is_cleared'], group_by: 'Transaction Type' })).toBe(true);
    expect(valid({ account: '35&x=1' })).toBe(false);
    expect(valid({ start_date: '10/01/2026' })).toBe(false);
    expect(valid({ columns: ['balance'] })).toBe(false);
    expect(valid({ columns: [] })).toBe(false);
    expect(valid({ max_rows: 1001 })).toBe(false);
  });
});
